"""Publish one source against a pinned HF tree, or recover confirmed withdrawals."""
import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path

from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi


SOURCES = ("jawiki", "real-persona-chat")


def publisher(*args, env=None):
    return subprocess.check_output(
        ["node", "scripts/prepare-public-diff.mjs", os.environ["CORPUS_ORIGIN"], *args],
        env=env, text=True,
    )


def legacy_files(slug):
    paths = {f"{slug}/pending.jsonl"}
    if slug == "jawiki":
        paths.update(("data.jsonl", "pending.jsonl", "manifest.json"))
    return paths


def publish_source(slug, archive=None):
    repo = os.environ["HF_DATASET"]
    api = HfApi(token=True)
    head = api.repo_info(repo, repo_type="dataset").sha
    files = set(api.list_repo_files(repo, repo_type="dataset", revision=head))
    available = [s for s in SOURCES if f"{s}/data.jsonl" in files]
    env = {**os.environ, "CORPUS_HF_COMMIT": head, "CORPUS_PUBLICATION_SOURCE": slug,
           "CORPUS_HF_AVAILABLE": json.dumps(available)}
    with tempfile.TemporaryDirectory() as directory:
        args = [repo, directory] + ([archive] if archive else [])
        result = json.loads(publisher(*args, env=env))
        state = result["state"]
        if state["source"] != slug:
            raise ValueError("Snapshot scope changed")
        if not result["changed"]:
            return
        additions = ["README.md"]
        paths = legacy_files(slug)
        current = [f"{slug}/data.jsonl", f"{slug}/manifest.json"]
        if slug in state["withdrawn"]:
            paths.update(current)
        else:
            additions.extend(current)
        operations = [CommitOperationDelete(path_in_repo=p) for p in sorted(paths & files)]
        operations.extend(CommitOperationAdd(path_in_repo=p, path_or_fileobj=Path(directory) / p)
                          for p in additions)
        publisher("--verify-state", json.dumps(state))
        api.create_commit(repo_id=repo, repo_type="dataset", parent_commit=head, operations=operations,
                          commit_message=f"Update {slug} reading corrections")


def publish_withdrawals():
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
    paths = {f"{slug}/{name}" for slug in confirmed for name in ("data.jsonl", "manifest.json")}
    for slug in confirmed:
        paths.update(legacy_files(slug))
    available = [slug for slug in SOURCES
                 if slug not in confirmed and f"{slug}/data.jsonl" in files]
    card = publisher("--available-card", json.dumps(available)).encode()
    operations = [CommitOperationDelete(path_in_repo=path) for path in sorted(paths & files)]
    operations.append(CommitOperationAdd(path_in_repo="README.md", path_or_fileobj=card))
    api.create_commit(repo_id=repo, repo_type="dataset", parent_commit=head, operations=operations,
                      commit_message="Apply confirmed corpus withdrawals")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--source", choices=SOURCES)
    mode.add_argument("--withdrawals", action="store_true")
    parser.add_argument("--archive")
    args = parser.parse_args()
    if args.withdrawals:
        publish_withdrawals()
    else:
        publish_source(args.source, args.archive)
