"""Withdraw confirmed sources even when the normal multi-source export failed."""
import json
import os
import subprocess

from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi


def publisher(command, argument):
    return subprocess.check_output(
        ["node", "scripts/prepare-public-diff.mjs", os.environ["CORPUS_ORIGIN"], command, argument],
        text=True,
    )


def publish():
    candidates = json.loads(publisher("--withdrawals", "all"))
    if not candidates:
        return
    repo = os.environ["HF_DATASET"]
    # Pin the inventory and require that same parent when committing the card and deletions.
    api = HfApi(token=True)
    head = api.repo_info(repo, repo_type="dataset").sha
    files = set(api.list_repo_files(repo, repo_type="dataset", revision=head))
    confirmed = json.loads(publisher("--withdrawals", ",".join(candidates)))
    if not confirmed:
        return
    paths = {f"{slug}/{name}" for slug in confirmed for name in ("data.jsonl", "manifest.json", "pending.jsonl")}
    if "jawiki" in confirmed:
        paths.update(("data.jsonl", "pending.jsonl", "manifest.json"))
    available = [slug for slug in ("jawiki", "real-persona-chat")
                 if slug not in confirmed and f"{slug}/data.jsonl" in files]
    card = publisher("--available-card", json.dumps(available)).encode()
    operations = [CommitOperationDelete(path_in_repo=path) for path in sorted(paths & files)]
    operations.append(CommitOperationAdd(path_in_repo="README.md", path_or_fileobj=card))
    api.create_commit(repo_id=repo, repo_type="dataset", parent_commit=head, operations=operations,
                      commit_message="Apply confirmed corpus withdrawals")


if __name__ == "__main__":
    publish()
