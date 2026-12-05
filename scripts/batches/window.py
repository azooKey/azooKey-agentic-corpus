"""Prepare the next corpus window from a read-only inventory and immutable sources."""
import argparse
import csv
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile


def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def key(dataset, revision, sample):
    parts = [dataset, revision, sample["source_id"], sample["task_type"], sample["task_version"]]
    if not all(isinstance(s, str) and s.strip() and s == s.strip() for s in parts[:4]):
        raise ValueError("Empty or noncanonical sample identity")
    if type(parts[4]) is not int or parts[4] < 1:
        raise ValueError("Invalid task version")
    return encode(parts)


def rows(path):
    with path.open(encoding="utf8") as stream:
        for line, raw in enumerate(stream, 1):
            if not raw.strip():
                continue
            try:
                yield json.loads(raw)
            except ValueError as error:
                raise ValueError(f"{path}:{line}: invalid JSON") from error


def fingerprint(path):
    with path.open("rb") as stream:
        digest = hashlib.sha256()
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
        return digest.hexdigest()


def load_inventory(db, path):
    seen = 0
    end = None
    for row in rows(path):
        if "inventory_version" in row:
            if end is not None or row["inventory_version"] != 1:
                raise ValueError("Invalid inventory trailer")
            end = row["rows"]
            continue
        sample = row["sample"]
        identity = key(row["dataset"], row["revision"], sample)
        if type(row["finished"]) is not bool or row["finished"] != isinstance(row["evidence"], dict):
            raise ValueError("Invalid inventory disposition")
        db.execute("insert into live values (?, ?, ?, ?)",
                   (identity, sample["id"], row["finished"], encode(row)))
        seen += 1
    if type(end) is not int or end != seen:
        raise ValueError("Incomplete inventory")


def load_sources(db, path):
    for source in json.loads(path.read_text(encoding="utf8")):
        for sample in rows(path.parent / source["path"]):
            pool = sample.get("pool", "priority")
            if pool not in ("priority", "random", "gold", "holdout"):
                raise ValueError("Invalid sample pool")
            if pool in ("gold", "holdout"):
                continue
            identity = key(source["dataset"], source["revision"], sample)
            rank = hashlib.sha256(identity.encode()).digest()
            db.execute("insert into candidates values (?, ?, ?)", (identity, rank, encode(sample)))


def check_source_identity(db):
    matches = db.execute("""with known as (
          select key, record from live union all select key, record from archived
        ) select c.key, c.sample, k.record from known k join candidates c on c.key=k.key""")
    for identity, candidate, record in matches:
        incoming = json.loads(candidate)
        existing = json.loads(record)["sample"]
        if (incoming["input"] != existing["input"] or
                incoming.get("source_group_id") != existing.get("source_group_id") or
                incoming.get("pool", "priority") != existing.get("pool", "priority") or
                incoming.get("priority", 0) != existing.get("priority", 0)):
            raise ValueError(f"Source content changed under an existing identity: {identity}")


def write_lines(path, records):
    count = 0
    with path.open("x", encoding="utf8") as out:
        for (line,) in records:
            out.write(line + "\n")
            count += 1
    return {"rows": count, "sha256": fingerprint(path)}


def check(bundle):
    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf8"))
    if manifest["version"] != 1:
        raise ValueError("Unknown window format")
    for name in ("archive", "retire", "carry", "admit"):
        path = bundle / (name + ".jsonl")
        with path.open("rb") as stream:
            count = sum(1 for _ in stream)
        if manifest[name] != {"rows": count, "sha256": fingerprint(path)}:
            raise ValueError(f"{name}: archive verification failed")
    return manifest


def plan(inventory, sources, output, previous, capacity):
    if not 0 < capacity <= 100_000:
        raise ValueError("Capacity must be between 1 and 100000")
    if output.exists():
        raise FileExistsError(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        staging = Path(temp) / "bundle"
        staging.mkdir(mode=0o700)
        db = sqlite3.connect(Path(temp) / "plan.sqlite3")
        try:
            db.executescript("""
              create table live (key text primary key, id text unique, finished integer, record text);
              create table archived (key text primary key, id text unique, record text);
              create table candidates (key text primary key, rank blob, sample text);
            """)
            load_inventory(db, inventory)
            if previous:
                check(previous)
                for row in rows(previous / "archive.jsonl"):
                    sample = row["sample"]
                    identity = key(row["dataset"], row["revision"], sample)
                    db.execute("insert into archived values (?, ?, ?)", (identity, sample["id"], encode(row)))
                for name in ("carry", "admit"):
                    for row in rows(previous / (name + ".jsonl")):
                        identity = key(row["dataset"], row["revision"], row["sample"])
                        live = db.execute("select id from live where key=?", (identity,)).fetchone()
                        if not live or (name == "carry" and live[0] != row["sample"]["id"]):
                            raise ValueError(f"Missing sample from previous window: {identity}")
            load_sources(db, sources)
            check_source_identity(db)
            conflict = db.execute("""select l.key from live l join archived a using(key)
                where l.id <> a.id or json_extract(l.record,'$.sample.input_hash')
                                  <> json_extract(a.record,'$.sample.input_hash') limit 1""").fetchone()
            if conflict:
                raise ValueError(f"Archived sample identity changed: {conflict[0]}")
            db.execute("delete from archived where key in (select key from live)")
            db.execute("insert into archived select key,id,record from live where finished")
            manifest = {"version": 1, "capacity": capacity,
                        "previous": fingerprint(previous / "manifest.json") if previous else None}
            manifest["retire"] = write_lines(staging / "retire.jsonl", db.execute(
                "select record from live where finished order by key"))
            manifest["archive"] = write_lines(staging / "archive.jsonl", db.execute(
                "select record from archived order by key"))
            manifest["carry"] = write_lines(staging / "carry.jsonl", db.execute(
                "select record from live where not finished order by key"))
            room = max(0, capacity - manifest["carry"]["rows"])
            selected = db.execute("""with selected as (
                select key, rank, sample from candidates c
                where not exists (select 1 from live l where l.key=c.key)
                  and not exists (select 1 from archived a where a.key=c.key)
                order by rank,key limit ?)
                select json_object('dataset',json_extract(key,'$[0]'),
                  'revision',json_extract(key,'$[1]'),'sample',json(sample)) from selected
                order by json_extract(key,'$[0]'),json_extract(key,'$[1]'),rank,key""", (room,))
            manifest["admit"] = write_lines(staging / "admit.jsonl", selected)
            (staging / "manifest.json").write_text(encode(manifest) + "\n", encoding="utf8")
            check(staging)
            staging.rename(output)
            return manifest
        finally:
            db.close()


def publication_input(bundle, output):
    """Only final public reading facts leave the private operator bundle."""
    check(bundle)
    with output.open("x", encoding="utf8") as out:
        for row in rows(bundle / "archive.jsonl"):
            sample = row["sample"]
            if sample["task_type"] != "reading_review":
                continue
            resolution = row["evidence"]["resolution"]
            state = resolution["state"]
            verdict = resolution["result"]["verdict"]
            if not (state == "verified" or (state == "provisional" and verdict == "correct")):
                raise ValueError("Archive includes unfinished work")
            fact = {"source_sample_id": sample["source_id"], "source_group_id": sample["source_group_id"],
                    "task_version": sample["task_version"], "text": sample["input"]["text"],
                    "initial_reading": sample["input"]["reading"], "state": state,
                    "verified_reading": resolution["result"].get("corrected_reading"),
                    "verdict": verdict, "quality_control_version": resolution["qc_version"], "proposals": []}
            out.write(encode({"dataset": row["dataset"], "revision": row["revision"], "fact": fact}) + "\n")
    return {"sha256": fingerprint(output)}


def archive_round(bundle, original):
    """Use the latest evidence for the samples retired in the selected round."""
    if original is None:
        yield from rows(bundle / "archive.jsonl")
        return
    check(original)
    wanted = {row["sample"]["id"] for row in rows(original / "retire.jsonl")}
    for row in rows(bundle / "archive.jsonl"):
        if row["sample"]["id"] in wanted:
            wanted.remove(row["sample"]["id"])
            yield row
    if wanted:
        raise ValueError("The selected round includes samples outside the current archive")


def database_script(bundle, stream, rotate, original=None):
    manifest = check(bundle)
    print(r"\set ON_ERROR_STOP on", file=stream)
    print("begin;", file=stream)
    print("create temp table restore_records (record jsonb not null) on commit drop;", file=stream)
    print(r"\copy restore_records from stdin with (format csv)", file=stream)
    writer = csv.writer(stream, lineterminator="\n")
    records = rows(bundle / "retire.jsonl") if rotate else archive_round(bundle, original)
    for record in records:
        writer.writerow([encode(record)])
    print(r"\.", file=stream)
    digest = fingerprint(bundle / "manifest.json")
    parent = manifest["previous"]
    if parent is not None and (len(parent) != 64 or any(c not in "0123456789abcdef" for c in parent)):
        raise ValueError("Invalid parent digest")
    if type(manifest["capacity"]) is not int or not 0 < manifest["capacity"] <= 100000:
        raise ValueError("Invalid window capacity")
    parent_sql = "'" + parent + "'" if parent else "null"
    print("create temp table rotation as select '" + digest + "'::text as digest, " + parent_sql +
          "::text as parent, " + str(manifest["capacity"]) + " as capacity, " +
          ("false" if original else "true") + " as full_restore;", file=stream)
    scripts = Path(__file__).parent
    print((scripts / "lock.sql").read_text(), file=stream)
    if rotate:
        print(r"select exists(select from corpus.window_head h join rotation r using(digest)) already_applied \gset", file=stream)
        print(r"\if :already_applied", file=stream)
        print(r"\echo Window already applied.", file=stream)
        print(r"\else", file=stream)
        print("create temp table current_inventory on commit drop as", file=stream)
        print((scripts / "inventory.sql").read_text(), file=stream)
    print((scripts / ("retire.sql" if rotate else "restore.sql")).read_text(), file=stream)
    if rotate:
        print(r"\endif", file=stream)
    print("commit;", file=stream)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    cli = parser.add_subparsers(dest="command", required=True)
    prepare = cli.add_parser("plan")
    for arg in ("inventory", "sources", "output"):
        prepare.add_argument("--" + arg, type=Path, required=True)
    prepare.add_argument("--previous", type=Path)
    prepare.add_argument("--capacity", type=int, default=100_000)
    verify = cli.add_parser("verify")
    verify.add_argument("bundle", type=Path)
    for name in ("restore-sql", "rotate-sql"):
        script = cli.add_parser(name)
        script.add_argument("bundle", type=Path)
        script.add_argument("output", type=Path)
        if name == "restore-sql":
            script.add_argument("--round", type=Path, dest="original")
    publication = cli.add_parser("publication-input")
    publication.add_argument("bundle", type=Path)
    publication.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.command == "plan":
        result = plan(args.inventory, args.sources, args.output, args.previous, args.capacity)
    elif args.command == "publication-input":
        result = publication_input(args.bundle, args.output)
    elif args.command in ("restore-sql", "rotate-sql"):
        with args.output.open("x", encoding="utf8", newline="") as stream:
            database_script(args.bundle, stream, args.command == "rotate-sql", getattr(args, "original", None))
        result = {"output": str(args.output)}
    else:
        result = check(args.bundle)
    print(json.dumps(result, indent=2))
