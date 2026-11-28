"""Prepare revision-linked Wikipedia reading-review batches from local XML dumps."""

import argparse
import bz2
import hashlib
import json
from pathlib import Path
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET

import mwparserfromhell

SENTENCE_BREAK = re.compile(r"(?<=。)")
LINK_OR_LABEL = re.compile(r"(?:https?://|\[\[|\{\{|[<>|「」『』“”\"]|\[\d+\])")
KANJI = re.compile(r"[㐀-鿿々〆]")
EMPTY_GLOSS = re.compile(r"(?<=[ぁ-ゖァ-ヺー㐀-鿿々])(?:（\s*）|\(\s*\))")
LEADING_MARKUP = re.compile(r"^[:;*#=|]")
JAPANESE = re.compile(r"[ぁ-ゖァ-ヺ㐀-鿿々]")
EXCLUDED_TAGS = {"ref", "references", "gallery", "math", "table", "timeline", "score", "syntaxhighlight"}


def articles(path):
    with bz2.open(path, "rb") as stream:
        nodes = ET.iterparse(stream, events=("start", "end"))
        _, root = next(nodes)
        ns = root.tag.split("}")[0] + "}"
        for event, page in nodes:
            if event != "end" or page.tag != ns + "page":
                continue
            try:
                if page.findtext(ns + "ns") != "0" or page.find(ns + "redirect") is not None:
                    continue
                rev = page.find(ns + "revision")
                if rev is None:
                    continue
                raw = rev.findtext(ns + "text")
                if not raw:
                    continue
                page_id = page.findtext(ns + "id")
                rev_id = rev.findtext(ns + "id")
                if page_id and rev_id:
                    yield page_id, rev_id, raw
            finally:
                page.clear()
                root.clear()


def lead_sentences(raw):
    # The lead is generally self-contained. Drop references, media, infoboxes and list markup.
    lead = re.split(r"(?m)^\s*==[^=]", raw, maxsplit=1)[0]
    if len(lead) > 30_000:
        return
    parsed = mwparserfromhell.parse(lead)
    for marker in list(parsed.ifilter_tags(recursive=False)):
        if str(marker.tag).casefold() in EXCLUDED_TAGS:
            parsed.remove(marker)
    for marker in list(parsed.ifilter_wikilinks(recursive=False)):
        if str(marker.title).split(":", 1)[0].casefold() in {"file", "image", "category", "ファイル", "画像", "カテゴリ"}:
            parsed.remove(marker)
    for paragraph in parsed.strip_code(normalize=True, collapse=True).splitlines():
        # Templates removed by strip_code can leave empty glosses after a term.
        paragraph = EMPTY_GLOSS.sub("", paragraph)
        paragraph = re.sub(r"\s+", " ", paragraph).strip()
        if not paragraph or LEADING_MARKUP.search(paragraph):
            continue
        for sentence in SENTENCE_BREAK.split(paragraph):
            sentence = sentence.strip()
            if not 24 <= len(sentence) <= 120 or not sentence.endswith("。"):
                continue
            if LINK_OR_LABEL.search(sentence) or not KANJI.search(sentence):
                continue
            if len(JAPANESE.findall(sentence)) < len(sentence) * 0.48:
                continue
            yield sentence


def normalize_spaces(reading):
    def replace(match):
        left = reading[:match.start()].rstrip(".’'")[-1:]
        right = reading[match.end():match.end() + 1]
        return " " if left and right and all("LATIN" in unicodedata.name(char, "") for char in (left, right)) else ""

    return re.sub(r"\s+", replace, reading)


def normalize_reading(reading):
    reading = normalize_spaces(unicodedata.normalize("NFKC", reading))
    reading = "".join(
        chr(ord(c) + 0x60) if "ぁ" <= c <= "ゖ" or c in "ゝゞ" else c
        for c in reading
    )
    if not reading or len(reading) > 800 or KANJI.search(reading):
        return None
    if not all(
        "ァ" <= c <= "ヺ" or c in "ヽヾー " or unicodedata.category(c)[0] in "MNPS"
        or "LATIN" in unicodedata.name(c, "")
        for c in reading
    ):
        return None
    return reading


def extract_batch(dump, count, seen):
    written = 0
    for page_id, revision_id, raw in articles(dump):
        per_article = 0
        for sentence in lead_sentences(raw):
            normal = "".join(unicodedata.normalize("NFKC", sentence).split())
            if normal in seen:
                continue
            digest = hashlib.sha256(sentence.encode()).hexdigest()[:16]
            seen.add(normal)
            yield {
                "source_id": f"{page_id}:{revision_id}:{digest}",
                "source_group_id": f"https://ja.wikipedia.org/wiki/Special:PermanentLink/{revision_id}",
                "source_archive": dump.name,
                "text": sentence,
            }
            written += 1
            per_article += 1
            if written == count:
                return
            if per_article == 3:
                break
    raise ValueError(f"{dump.name}: needed {count} eligible sentences, found {written}")


def records_from(path, fields):
    records = {}
    with path.open(encoding="utf-8") as source:
        for line_no, line in enumerate(source, 1):
            try:
                record = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"{path}:{line_no}: {error.msg}") from error
            if not isinstance(record, dict) or not all(isinstance(record.get(key), str) and record[key].strip() for key in fields):
                raise ValueError(f"{path}:{line_no}: expected non-empty {', '.join(fields)}")
            source_id = record["source_id"]
            if source_id in records:
                raise ValueError(f"{path}:{line_no}: duplicate source_id {source_id}")
            records[source_id] = record
    return records


def assemble(candidates_path, readings_path, count):
    candidates = records_from(candidates_path, ("source_id", "source_group_id", "source_archive", "text"))
    readings = records_from(readings_path, ("source_id", "text", "reading"))
    for source_id, annotated in readings.items():
        if source_id not in candidates or annotated["text"] != candidates[source_id]["text"]:
            raise ValueError(f"{readings_path}: source_id or text does not match the extracted candidate: {source_id}")

    by_archive = {}
    for source_id, candidate in candidates.items():
        batch = by_archive.setdefault(candidate["source_archive"], [])
        annotated = readings.get(source_id)
        reading = normalize_reading(annotated["reading"]) if annotated else None
        if reading is None:
            continue
        digest = hashlib.sha256(candidate["text"].encode()).hexdigest()
        batch.append({
            "source_id": source_id,
            "source_group_id": candidate["source_group_id"],
            "task_type": "reading_review",
            "task_version": 1,
            "pool": "random" if int(digest[:8], 16) % 20 == 0 else "priority",
            "input": {"text": candidate["text"], "reading": reading},
        })

    if not by_archive or count < len(by_archive):
        raise ValueError("count must be at least the number of source archives")
    per_archive, remainder = divmod(count, len(by_archive))
    output = []
    for index, (archive, batch) in enumerate(by_archive.items()):
        needed = per_archive + (index < remainder)
        if len(batch) < needed:
            raise ValueError(f"{archive}: needed {needed} usable readings, found {len(batch)}; extract more candidates")
        output.extend(batch[:needed])
    return output


def write_records(path, records):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as output:
        for record in records:
            output.write(json.dumps(record, ensure_ascii=False) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    extract = commands.add_parser("extract", help="extract raw candidate text and provenance")
    extract.add_argument("dumps", nargs="+", type=Path)
    extract.add_argument("--count", type=int, default=12_000)
    assemble_command = commands.add_parser("assemble", help="combine candidates with external readings")
    assemble_command.add_argument("--candidates", type=Path, required=True)
    assemble_command.add_argument("--readings", type=Path, required=True)
    assemble_command.add_argument("--count", type=int, default=10_000)
    for command in (extract, assemble_command):
        command.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    if args.command == "extract":
        if args.count < len(args.dumps):
            parser.error("count must be at least the number of dumps")
        if len({dump.name for dump in args.dumps}) != len(args.dumps):
            parser.error("dump basenames must be unique")
        seen = set()
        per_dump, remainder = divmod(args.count, len(args.dumps))
        records = [
            record
            for index, dump in enumerate(args.dumps)
            for record in extract_batch(dump, per_dump + (index < remainder), seen)
        ]
    else:
        records = assemble(args.candidates, args.readings, args.count)
    write_records(args.output, records)
    print(f"{len(records)} rows in {args.output}")


if __name__ == "__main__":
    main()
