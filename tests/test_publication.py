import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from huggingface_hub import CommitOperationDelete

spec = importlib.util.spec_from_file_location("publication", "scripts/publish-corrections.py")
publication = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publication)


class Publication(unittest.TestCase):
    def test_daily_commits(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(publication, "HfApi") as hub:
            root = Path(tmp)
            mock = root / "fetch.mjs"
            mock.write_text("""
              import {existsSync, writeFileSync} from 'node:fs'
              globalThis.fetch = async input => {
                const [, , , , dataset, revision] = new URL(input).pathname.split('/')
                let code = Number(dataset === 'jawiki' ? process.env.WIKI : process.env.CHAT)
                const marker = process.env.PAGE_FAILURE_MARKER
                if (marker && new URL(input).searchParams.has('after')) {
                  writeFileSync(marker, '')
                  code = Number(process.env.PAGE_FAILURE)
                } else if (marker && existsSync(marker)) {
                  code = Number(process.env.POLICY_AFTER_FAILURE)
                }
                const meta = {dataset,source_revision:revision,generation:null,evidence_epoch:Number(process.env.EPOCH)}
                if (code !== 200) return Response.json({...meta,status:'withdrawn'}, {status:code})
                return Response.json({...meta,next_cursor:marker ? '1' : null,name:'fixture',source_url:'https://example.org',
                  license:'CC0',attribution:'test',items:[{id:'1',source_sample_id:'a',task_version:1,
                  source_group_id:'https://example.org/a',text:'橋',initial_reading:'ハシ',state:'pending',
                  verdict:null,quality_control_version:'1',proposals:meta.evidence_epoch === 1 ? ['バシ'] : []}]})
              }
            """)
            tree = root / "tree"
            tree.mkdir()
            api = hub.return_value
            api.repo_info.return_value.sha = "head"
            api.list_repo_files.side_effect = lambda *a, **kw: [p.relative_to(tree).as_posix()
                                                                 for p in tree.rglob("*") if p.is_file()]
            api.hf_hub_download.side_effect = lambda **kw: tree / kw["filename"]

            def commit(**kw):
                self.assertEqual(kw["parent_commit"], api.repo_info.return_value.sha)
                for op in kw["operations"]:
                    path = tree / op.path_in_repo
                    if isinstance(op, CommitOperationDelete):
                        path.unlink()
                    else:
                        path.parent.mkdir(exist_ok=True)
                        with op.as_file() as stream:
                            path.write_bytes(stream.read())
                api.repo_info.return_value.sha += "-next"

            api.create_commit.side_effect = commit
            def publish(slug, archive=None):
                decision = json.loads(publication.publisher("--policy", slug))
                publication.publish_source(decision, archive)

            with patch.dict(os.environ, HF_DATASET="test/repo", CORPUS_ORIGIN="https://corpus.invalid",
                            CORPUS_PUBLICATION_PROTOCOL="window-v1", NODE_OPTIONS=f"--import={mock.as_uri()}",
                            WIKI="200", CHAT="200", EPOCH="1"):
                publish("jawiki")
                publish("real-persona-chat")
                data = tree / "jawiki/data.jsonl"
                manifest = json.loads((tree / "jawiki/manifest.json").read_text())
                self.assertNotIn("readme_sha256", manifest)
                self.assertEqual(json.loads(data.read_text())["proposed_readings"], ["バシ"])
                data.unlink()
                publish("jawiki")
                self.assertTrue(data.exists())
                publish("jawiki")
                self.assertEqual(api.create_commit.call_count, 3)
                with patch.dict(os.environ, CHAT="404", EPOCH="2"):
                    with self.assertRaises(subprocess.CalledProcessError):
                        publish("real-persona-chat")
                    # Permission changes as the large-file transfer completes.
                    api.preupload_lfs_files.side_effect = lambda **kw: os.environ.update(EPOCH="3")
                    with self.assertRaisesRegex(ValueError, "before commit"):
                        publish("jawiki")
                    self.assertEqual(api.create_commit.call_count, 3)
                    api.preupload_lfs_files.side_effect = None
                    publish("jawiki")
                    self.assertEqual(json.loads(data.read_text())["proposed_readings"], [])
                    self.assertIn("real-persona-chat/data.jsonl", (tree / "README.md").read_text())
                    old_data = data.read_bytes()
                    marker = root / "page-failed"
                    with patch.dict(os.environ, PAGE_FAILURE_MARKER=str(marker)):
                        before = api.create_commit.call_count
                        for code in ("404", "410"):
                            with patch.dict(os.environ, PAGE_FAILURE=code, POLICY_AFTER_FAILURE="200"):
                                with self.assertRaises(subprocess.CalledProcessError):
                                    publish("jawiki")
                            marker.unlink()
                            self.assertEqual(api.create_commit.call_count, before)
                            self.assertEqual(data.read_bytes(), old_data)
                        with patch.dict(os.environ, PAGE_FAILURE="410", POLICY_AFTER_FAILURE="410"):
                            publish("jawiki")
                        self.assertEqual(api.create_commit.call_count, before + 1)
                        self.assertFalse(data.exists())
                        self.assertFalse((tree / "jawiki/manifest.json").exists())
                        self.assertNotIn("jawiki/data.jsonl", (tree / "README.md").read_text())
                        self.assertTrue((tree / "real-persona-chat/data.jsonl").exists())
                    publish("jawiki")

                    def withdraw_while_uploading(**kw):
                        self.assertTrue(any(op.path_in_repo == "jawiki/data.jsonl" for op in kw["additions"]))
                        os.environ["WIKI"] = "410"
                        api.preupload_lfs_files.side_effect = None

                    # A changed source would produce a different snapshot. Withdraw it
                    # during transfer and then reinstate it during deletion preparation.
                    with patch.dict(os.environ, EPOCH="1"):
                        def change_twice(**kw):
                            withdraw_while_uploading(**kw)
                            api.preupload_lfs_files.side_effect = lambda **kwargs: os.environ.update(WIKI="200")
                        api.preupload_lfs_files.side_effect = change_twice
                        with self.assertRaisesRegex(ValueError, "before commit"):
                            publish("jawiki")
                        self.assertEqual(data.read_bytes(), old_data)
                        self.assertEqual(os.environ["WIKI"], "200")
                        before = api.create_commit.call_count
                        api.preupload_lfs_files.side_effect = withdraw_while_uploading
                        publish("jawiki")
                        self.assertEqual(api.create_commit.call_count, before + 1)
                        self.assertFalse(data.exists())
                        self.assertFalse((tree / "jawiki/manifest.json").exists())
                    with patch.dict(os.environ, WIKI="410"):
                        publish("jawiki", str(root / "unavailable-archive"))
                    self.assertFalse(data.exists())
                    self.assertNotIn("jawiki/data.jsonl", (tree / "README.md").read_text())
                    self.assertTrue((tree / "real-persona-chat/data.jsonl").is_file())
