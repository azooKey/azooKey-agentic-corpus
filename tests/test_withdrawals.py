import importlib.util
import os
import unittest
from unittest.mock import patch

from huggingface_hub import CommitOperationAdd, CommitOperationDelete

spec = importlib.util.spec_from_file_location("withdrawals", "scripts/publish-withdrawals.py")
withdrawals = importlib.util.module_from_spec(spec)
spec.loader.exec_module(withdrawals)


class Withdrawals(unittest.TestCase):
    def test_commit_deletes_only_reconfirmed_files_and_keeps_other_source_on_card(self):
        files = ["README.md", "data.jsonl", "jawiki/data.jsonl", "jawiki/manifest.json",
                 "real-persona-chat/data.jsonl", "real-persona-chat/manifest.json"]
        real_publisher = withdrawals.publisher

        def publisher(command, arg):
            if command == "--available-card":
                return real_publisher(command, arg)
            return '["jawiki","real-persona-chat"]' if arg == "all" else '["jawiki"]'

        with patch.dict(os.environ, HF_DATASET="test/corpus", CORPUS_ORIGIN="https://corpus.invalid"), \
                patch.object(withdrawals, "HfApi") as hub, patch.object(withdrawals, "publisher", side_effect=publisher):
            api = hub.return_value
            api.repo_info.return_value.sha = "snapshot"
            api.list_repo_files.return_value = files
            withdrawals.publish()
            commit = api.create_commit.call_args.kwargs
            self.assertEqual(commit["parent_commit"], "snapshot")
            self.assertEqual({op.path_in_repo for op in commit["operations"] if isinstance(op, CommitOperationDelete)},
                             {"jawiki/data.jsonl", "jawiki/manifest.json", "data.jsonl"})
            card, = (op for op in commit["operations"] if isinstance(op, CommitOperationAdd))
            self.assertEqual(card.path_in_repo, "README.md")
            self.assertNotIn(b"jawiki/data.jsonl", card.path_or_fileobj)
            self.assertIn(b"real-persona-chat/data.jsonl", card.path_or_fileobj)

    def test_reinstated_permission_cancels_commit(self):
        with patch.dict(os.environ, HF_DATASET="test/corpus"), patch.object(withdrawals, "HfApi") as hub, \
                patch.object(withdrawals, "publisher", side_effect=['["jawiki"]', '[]']):
            withdrawals.publish()
            hub.return_value.create_commit.assert_not_called()
