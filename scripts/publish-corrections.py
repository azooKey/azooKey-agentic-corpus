"""Commit one source using the same pinned HF tree for comparisons and writes."""
import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path

from huggingface_hub import CommitOperationAdd, CommitOperationDelete, HfApi


def publisher(*args):
    return subprocess.check_output(
        ["node", "scripts/prepare-public-diff.mjs", os.environ["CORPUS_ORIGIN"], *args], text=True,
    )


def publish_source(policy, archive=None):
    repo = os.environ["HF_DATASET"]
    slug = policy["source"]
    api = HfApi(token=True)
    head = api.repo_info(repo, repo_type="dataset").sha
    files = set(api.list_repo_files(repo, repo_type="dataset", revision=head))

    def matches(path, content):
        if path not in files:
            return False
        previous = api.hf_hub_download(repo_id=repo, filename=path, repo_type="dataset", revision=head)
        return Path(previous).read_bytes() == content

    data = f"{slug}/data.jsonl"
    manifest = f"{slug}/manifest.json"
    obsolete = {f"{slug}/pending.jsonl"}
    if slug == "jawiki":
        obsolete.update(("data.jsonl", "pending.jsonl", "manifest.json"))
    available = {p.split("/")[0] for p in files if p.endswith("/data.jsonl")}
    additions = []
    with tempfile.TemporaryDirectory() as directory:
        if policy["withdrawn"]:
            available.discard(slug)
            obsolete.update((data, manifest))
        else:
            try:
                state = json.loads(publisher(slug, directory, *([archive] if archive else [])))
            except subprocess.CalledProcessError:
                # A page request can fail after the initial policy check.
                latest = json.loads(publisher("--policy", slug))
                if latest["withdrawn"]:
                    return publish_source(latest)
                raise
            if state != policy:
                raise ValueError("Publication state changed during generation")
            available.add(slug)
            local = Path(directory)
            if data not in files or not matches(manifest, (local / "manifest.json").read_bytes()):
                additions.extend(CommitOperationAdd(path_in_repo=p, path_or_fileobj=local / Path(p).name)
                                 for p in (data, manifest))

        card = publisher("--card", json.dumps(sorted(available))).encode()
        if not matches("README.md", card):
            additions.append(CommitOperationAdd(path_in_repo="README.md", path_or_fileobj=card))
        operations = [CommitOperationDelete(path_in_repo=p) for p in sorted(files & obsolete)] + additions
        # Reuse the uploaded operations so create_commit only publishes their references.
        if additions:
            api.preupload_lfs_files(repo_id=repo, repo_type="dataset", additions=additions, free_memory=False)
        latest = json.loads(publisher("--policy", slug))
        if not policy["withdrawn"] and latest["withdrawn"]:
            # Discard staged additions and use the normal withdrawal path. It reads
            # a fresh HF parent and rechecks the withdrawal before deleting anything.
            return publish_source(latest)
        if latest != policy:
            raise ValueError("Publication state changed before commit")
        if not operations:
            return
        api.create_commit(repo_id=repo, repo_type="dataset", parent_commit=head, operations=operations,
                          commit_message=f"Update {slug} reading corrections")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("policy", type=Path)
    parser.add_argument("--archive")
    args = parser.parse_args()
    publish_source(json.loads(args.policy.read_text()), args.archive)
