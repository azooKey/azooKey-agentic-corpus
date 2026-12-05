import hashlib
import io
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest

from window import check, encode, plan, publication_input, release_sql, rows


def source(n):
    return {"source_id": str(n), "task_type": "reading_review", "task_version": 1,
            "source_group_id": "https://example.org/source",
            "input": {"text": "例", "reading": "レイ"}}


def inventory(n, finished):
    sample = dict(source(n), id=f"id-{n}", input_hash=f"hash-{n}")
    return {"dataset": "dialogue", "revision": "1", "sample": sample, "finished": finished,
            "evidence": {"resolution": {"state": "provisional", "qc_version": "1",
                                        "annotation_ids": ["a"], "result": {"verdict": "correct"}},
                         "annotations": [{"id":"a", "contributor_id":"owner", "invalidated_at":None, "terms_version": "private-terms"}]} if finished else None}


class Windows(unittest.TestCase):
    def test_rotation(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            sources = root / "sources.json"
            sources.write_text(encode([{"dataset": "dialogue", "revision": "1", "path": "candidates"}]))
            (root / "candidates").write_text("".join(encode(dict(source(n),input={"text":"例","reading":"れい"})) + "\n" for n in range(8)))
            live = root / "live"

            def write_inventory(records):
                trailer = {"inventory_version": 2, "rows": len(records)}
                live.write_text("".join(encode(r) + "\n" for r in [*records, trailer]))

            write_inventory([inventory(0, True), inventory(1, False)])
            one = root / "first"
            first = plan(live, sources, one, None, 3)
            self.assertEqual([first[k]["rows"] for k in ("archive", "carry", "admit")], [1, 1, 2])
            self.assertEqual(plan(live, sources, root / "repeat", None, 3), first)
            selected = [int(r["sample"]["source_id"]) for r in rows(one / "admit.jsonl")]
            self.assertEqual({r["sample"]["input"]["reading"] for r in rows(one / "admit.jsonl")}, {"レイ"})
            self.assertTrue(set(selected).isdisjoint([0, 1]))
            self.assertEqual(plan(live, sources, root / "full", None, 1)["admit"]["rows"], 0)
            with self.assertRaisesRegex(ValueError, "Missing sample"):
                plan(live, sources, root / "missing", one, 3)
            self.assertFalse((root / "missing").exists())
            # The same source list is reused. Reserve every unused source key except
            # one for evaluation after the first generation, even with spare capacity.
            remaining = sorted(set(range(2, 8)) - set(selected))
            evaluations = [{"dataset": "dialogue", "revision": "1",
                            "sample": dict(source(n), pool=("holdout" if i % 2 else "gold"))}
                           for i, n in enumerate(remaining[1:])]
            write_inventory([inventory(1, True), *(inventory(i, True) for i in selected), *evaluations])
            two = root / "second"
            second = plan(live, sources, two, one, 3)
            self.assertEqual([second[k]["rows"] for k in ("archive", "carry", "admit")], [4, 0, 1])
            self.assertEqual([int(r["sample"]["source_id"]) for r in rows(two / "admit.jsonl")], remaining[:1])
            projection = root / "publication"
            publication_input(two, projection)
            header, *published = rows(projection)
            digest = hashlib.sha256((two / "manifest.json").read_bytes()).hexdigest()
            self.assertEqual(header, {"generation": digest})
            self.assertEqual(len(published), 4)
            self.assertEqual(published[0]["owners"], [hashlib.sha256((digest + ":owner").encode()).hexdigest()])
            self.assertNotIn("private-terms", projection.read_text())
            self.assertEqual({r["fact"]["verdict"] for r in rows(projection) if "fact" in r}, {"correct"})

            with (two / "archive.jsonl").open("a") as f:
                f.write("{}\n")
            with self.assertRaisesRegex(ValueError, "verification failed"):
                check(two)
            live.write_text("")
            with self.assertRaisesRegex(ValueError, "Incomplete inventory"):
                plan(live, sources, root / "truncated", None, 3)

    def test_affected_accepts_uppercase_contributor_uuid(self):
        contributor = "aabbccdd-0000-4000-8000-123456789abc"
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            records = [inventory(i, True) for i in range(3)]
            for row in records:
                row["evidence"]["annotations"][0]["contributor_id"] = contributor
            records[2]["evidence"]["annotations"][0]["invalidated_at"] = "2026-12-05"
            (root / "inventory").write_text("".join(encode(r) + "\n" for r in
                [*records, {"inventory_version": 2, "rows": 3}]))
            (root / "sources").write_text("[]")
            bundle = root / "bundle"
            plan(root / "inventory", root / "sources", bundle, None, 3)
            command = [sys.executable, str(Path(__file__).with_name("window.py")), "affected", str(bundle)]
            for value in (contributor, contributor.upper()):
                self.assertEqual(subprocess.check_output([*command, value], text=True).splitlines(), ["id-0", "id-1"])
            invalid = subprocess.run([*command, "invalid"], capture_output=True)
            self.assertNotEqual(invalid.returncode, 0)

    def test_restore_reserves_capacity_across_generations(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            live, sources, ids = (root / name for name in ("live", "sources", "ids"))
            sources.write_text(encode([{"dataset":"dialogue","revision":"1","path":"candidates"}]))
            (root / "candidates").write_text(encode(source(2)) + "\n")
            dataset = "abcdef12-0000-4000-8000-123456789abc"
            archived = inventory(1, True)
            archived["sample"]["dataset_revision_id"] = dataset
            archived["evidence"]["resolution"]["state"] = "verified"

            def write_inventory(records):
                trailer = {"inventory_version":2,"rows":len(records)}
                live.write_text("".join(encode(r) + "\n" for r in [*records, trailer]))

            # Archive an old record while the new source is still unavailable.
            empty = root / "empty"
            empty.write_text("[]")
            write_inventory([archived])
            first = root / "one"
            plan(live, empty, first, None, 1)
            def release(arg):
                stream = io.StringIO()
                release_sql(first, arg, "training", stream)
                return stream.getvalue()
            self.assertIn(archived["sample"]["id"], release(dataset))
            self.assertEqual(release(dataset), release(dataset.upper()))
            # The evaluation importer checks the cold archive before sending a batch.
            evaluation = root / "evaluation.jsonl"
            other_dataset = "bbbbbbbb-0000-4000-8000-123456789abc"
            def eval_import(source_number, bundle=first, dataset_id=dataset):
                record = dict(source(source_number), pool="holdout", gold_results=[{"verdict":"correct"}])
                evaluation.write_text(encode(record) + "\n")
                mock = root / "evaluation.mjs"
                mock.write_text("""
                  globalThis.fetch = async (input, init) => {
                    if (new URL(input).pathname.endsWith('/corpus_dataset_list'))
                      return Response.json([
                        {id:process.env.DATASET,slug:'dialogue',revision:'1'},
                        {id:process.env.OTHER_DATASET,slug:'another-source',revision:'1'},
                      ])
                    const params = JSON.parse(init.body)
                    if (!new URL(input).pathname.endsWith('/corpus_import') ||
                        params.p_window !== process.env.DIGEST) throw Error('unexpected import')
                    return Response.json({inserted:1,unchanged:0})
                  }
                """)
                return subprocess.run(
                    ["node", "--import", str(mock), "--import", "tsx", "scripts/ops.ts", "import",
                     dataset_id.upper(), str(evaluation), str(bundle)], capture_output=True, text=True,
                    env={**os.environ, "SUPABASE_URL":"https://example.invalid", "SUPABASE_SECRET_KEY":"fixture",
                         "DATASET":dataset, "OTHER_DATASET":other_dataset,
                         "DIGEST":hashlib.sha256((bundle / "manifest.json").read_bytes()).hexdigest()})
            collision = eval_import(1)
            self.assertNotEqual(collision.returncode, 0)
            self.assertIn("IMPORT_CONFLICT", collision.stderr)
            fresh = eval_import(3)
            self.assertEqual(fresh.returncode, 0, fresh.stderr)
            self.assertEqual(json.loads(fresh.stdout)["inserted"], 1)
            write_inventory([])
            ids.write_text("id-1\n")
            for capacity in (1, 2):
                second = root / f"two-{capacity}"
                m = plan(live, sources, second, first, capacity, ids)
                self.assertEqual((m["restore"]["rows"], m["admit"]["rows"]), (1, capacity-1))
                if capacity == 2:
                    # The next ordinary sample isn't live until import-window runs.
                    collision = eval_import(2, second)
                    self.assertNotEqual(collision.returncode, 0)
                    self.assertIn("IMPORT_CONFLICT", collision.stderr)
                    other = eval_import(2, second, other_dataset)
                    self.assertEqual(other.returncode, 0, other.stderr)
                    admit = second / "admit.jsonl"
                    original = admit.read_bytes()
                    admit.write_bytes(b"")
                    damaged = eval_import(2, second)
                    self.assertNotEqual(damaged.returncode, 0)
                    self.assertIn("checksum", damaged.stderr)
                    admit.write_bytes(original)
                # Exercise the operator entry point using the actual v2 manifest.
                mock = root / "operator.mjs"
                mock.write_text("""
                  globalThis.fetch = async input => {
                    const path = new URL(input).pathname
                    if (path.endsWith('/corpus_dataset_list'))
                      return Response.json([{slug:'dialogue',revision:'1',id:'fixture'}])
                    if (path.endsWith('/corpus_window_import')) return Response.json({inserted:1,unchanged:0})
                    throw Error('Unexpected RPC ' + path)
                  }
                """)
                imported = subprocess.check_output(
                    ["node", "--import", str(mock), "--import", "tsx", "scripts/ops.ts", "import-window", str(second)],
                    env={**os.environ, "SUPABASE_URL":"https://example.invalid","SUPABASE_SECRET_KEY":"fixture"},
                    text=True)
                self.assertEqual(json.loads(imported)["inserted"], capacity-1)
                with self.assertRaisesRegex(ValueError, "Missing sample"):
                    plan(live, sources, root / "missing", second, capacity)
                write_inventory([archived] + ([inventory(2, False)] if capacity == 2 else []))
                third = plan(live, sources, root / f"three-{capacity}", second, capacity, ids)
                self.assertEqual((third["carry"]["rows"], third["restore"]["rows"]), (capacity, 0))
                write_inventory([])
            ids.write_text("missing")
            with self.assertRaisesRegex(ValueError, "Unknown sample"):
                plan(live, sources, root / "unknown", first, 1, ids)
