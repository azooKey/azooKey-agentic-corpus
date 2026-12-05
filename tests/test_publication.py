import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import os
import unittest
from unittest.mock import patch

from huggingface_hub import CommitOperationAdd, CommitOperationDelete

spec = importlib.util.spec_from_file_location("publication", "scripts/publish-corrections.py")
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


class Publication(unittest.TestCase):
    def test_commit_deletes_only_reconfirmed_files_and_keeps_other_source_on_card(self):
        files = ["README.md", "data.jsonl", "jawiki/data.jsonl", "jawiki/manifest.json",
                 "real-persona-chat/data.jsonl", "real-persona-chat/manifest.json"]
        real_publisher = publication.publisher

        def publisher(command, arg):
            if command == "--available-card":
                return real_publisher(command, arg)
            return '["jawiki","real-persona-chat"]' if arg == "all" else '["jawiki"]'

        with patch.dict(os.environ, HF_DATASET="test/corpus", CORPUS_ORIGIN="https://corpus.invalid"), \
                patch.object(publication, "HfApi") as hub, patch.object(publication, "publisher", side_effect=publisher):
            api = hub.return_value
            api.repo_info.return_value.sha = "snapshot"
            api.list_repo_files.return_value = files
            publication.publish_withdrawals()
            commit = api.create_commit.call_args.kwargs
            self.assertEqual(commit["parent_commit"], "snapshot")
            self.assertEqual({op.path_in_repo for op in commit["operations"] if isinstance(op, CommitOperationDelete)},
                             {"jawiki/data.jsonl", "jawiki/manifest.json", "data.jsonl"})
            card, = (op for op in commit["operations"] if isinstance(op, CommitOperationAdd))
            self.assertEqual(card.path_in_repo, "README.md")
            self.assertNotIn(b"jawiki/data.jsonl", card.path_or_fileobj)
            self.assertIn(b"real-persona-chat/data.jsonl", card.path_or_fileobj)

    def test_reinstated_permission_cancels_commit(self):
        with patch.dict(os.environ, HF_DATASET="test/corpus"), patch.object(publication, "HfApi") as hub, \
                patch.object(publication, "publisher", side_effect=['["jawiki"]', '[]']):
            publication.publish_withdrawals()
            hub.return_value.create_commit.assert_not_called()

    def test_consent_revocation_publishes_while_sibling_export_is_unavailable(self):
        # Keep an in-memory HF tree across daily runs. Use the real generator and
        # pre-upload verifier with HTTP fixtures, including stale consent at verification.
        with tempfile.TemporaryDirectory() as tmp, patch.object(publication, "HfApi") as hub:
            root = Path(tmp)
            preload = root / "fetch.mjs"
            preload.write_text("""
              import {readFileSync} from 'node:fs'
              globalThis.fetch = async input => {
                const url = new URL(input)
                if (url.hostname === 'huggingface.co') {
                  const tree = JSON.parse(readFileSync(process.env.TREE))
                  const path = url.pathname.split('/').slice(-2).join('/')
                  return new Response(tree[path] ?? '', {status:path in tree ? 200 : 404})
                }
                const [, , , , dataset, revision] = url.pathname.split('/')
                if (dataset === 'real-persona-chat') return new Response('', {status:404})
                const previous = process.env.DAY === '1'
                const epoch = !process.env.CORPUS_HF_COMMIT && process.env.STALE ? 3 : Number(process.env.DAY)
                return Response.json({dataset,source_revision:revision,generation:null,evidence_epoch:epoch,
                  next_cursor:null,name:'fixture',source_url:'https://example.org',license:'CC0',attribution:'test',
                  items:[{id:'1',source_sample_id:'a',source_group_id:'https://example.org/a',task_version:1,
                    text:'橋',initial_reading:'ハシ',state:'pending',verdict:null,quality_control_version:'1',
                    proposals:previous ? ['バシ'] : []}]})
              }
            """)
            sibling = "real-persona-chat/data.jsonl"
            tree = {sibling:"unchanged", "real-persona-chat/manifest.json":"unchanged"}
            tree_file = root / "tree"
            api = hub.return_value
            api.repo_info.return_value.sha = "head-0"
            api.list_repo_files.side_effect = lambda *args, **kwargs: list(tree)

            def commit(**kwargs):
                self.assertEqual(kwargs["parent_commit"], api.repo_info.return_value.sha)
                for op in kwargs["operations"]:
                    self.assertIsInstance(op, CommitOperationAdd)
                    tree[op.path_in_repo] = Path(op.path_or_fileobj).read_text()
                api.repo_info.return_value.sha += "-new"
                tree_file.write_text(json.dumps(tree))

            api.create_commit.side_effect = commit
            tree_file.write_text(json.dumps(tree))
            with patch.dict(os.environ, HF_DATASET="test/repo", CORPUS_ORIGIN="https://corpus.invalid",
                            CORPUS_PUBLICATION_PROTOCOL="window-v1", TREE=str(tree_file),
                            NODE_OPTIONS=f"--import={preload.as_uri()}", DAY="1"):
                publication.publish_source("jawiki")
                data = "jawiki/data.jsonl"
                self.assertEqual(json.loads(tree[data])["proposed_readings"], ["バシ"])
                with patch.dict(os.environ, DAY="2"):
                    with self.assertRaises(subprocess.CalledProcessError):
                        publication.publish_source("real-persona-chat")
                    with patch.dict(os.environ, STALE="1"), self.assertRaises(subprocess.CalledProcessError):
                        publication.publish_source("jawiki")
                    self.assertEqual(api.create_commit.call_count, 1)
                    publication.publish_source("jawiki")
                self.assertEqual(json.loads(tree[data])["proposed_readings"], [])
                self.assertIsNone(json.loads(tree[data])["reading"])
                self.assertEqual(tree[sibling], "unchanged")
                self.assertIn(sibling, tree["README.md"])
                self.assertEqual(api.create_commit.call_count, 2)
