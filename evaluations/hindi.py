"""Score synthetic Hindi pages. Provider calls require explicit --live."""

import argparse
import asyncio
import hashlib
import json
import re
import unicodedata
from collections import Counter
from pathlib import Path

import httpx
from dotenv import load_dotenv

from evaluations.cache import save_json

ROOT = Path("data/hindi")
CASES = Path(__file__).with_name("hindi_cases.json")


def normalize(text):
    return " ".join(unicodedata.normalize("NFC", text or "").split())


def distance(a, b):
    previous = list(range(len(b) + 1))
    for i, left in enumerate(a, 1):
        row = [i]
        for j, right in enumerate(b, 1):
            row.append(min(previous[j] + 1, row[-1] + 1, previous[j - 1] + (left != right)))
        previous = row
    return previous[-1]


def score(case, page):
    note = page.get("hindi") or {}
    expected = normalize(case["text"])
    present = bool(re.search("[ऀ-ॿ]", expected))
    result = Counter(
        pages=1,
        language=int(bool(note) == present),
        classification=int(page.get("document_type") == case["type"]),
    )
    if not present:
        return result
    original = normalize(note.get("original"))
    english = (note.get("english") or "").casefold()
    result.update(
        hindi_pages=1,
        marked_handwritten=int(note.get("handwritten") is True),
        characters=len(expected),
        edits=distance(expected, original),
        exact=int(expected == original),
        terms=len(case["terms"]),
        matched_terms=sum(
            bool(re.search(r"\b" + re.escape(t) + r"\b", english)) for t in case["terms"]
        ),
    )
    for key, value in case.get("fields", {}).items():
        observed = page.get(key)
        if key == "total_billed" and observed is not None:
            observed = float(observed)
        result["fields"] += 1
        result["matched_fields"] += int(value == observed)
    return result


async def run(live):
    if live:
        import os

        from app.core.gemini import worker_settings
        from app.core.gemini_constants import EXTRACTION_VERSION
        from app.services.extraction import extract

        load_dotenv(".env")
        key = os.environ["GEMINI_KEY"]
    total = Counter()
    versions = set()
    async with httpx.AsyncClient() as client:
        for case in json.loads(CASES.read_text()):
            name = case["id"]
            image = (ROOT / f"{name}.png").read_bytes()
            digest = hashlib.sha256(image).hexdigest()
            cache = ROOT / f"{name}.json"
            if live and not cache.exists():
                try:
                    packet, usage = await extract(client, key, [image])
                except httpx.HTTPStatusError as exc:
                    raise SystemExit(
                        f"Gemini returned HTTP {exc.response.status_code} for {name}"
                    ) from None
                save_json(
                    cache,
                    dict(
                        sha256=digest,
                        model=worker_settings().model,
                        version=EXTRACTION_VERSION,
                        page=packet.pages[0].model_dump(mode="json"),
                        usage=usage,
                    ),
                )
            if not cache.exists():
                raise SystemExit("No saved result. Run with --live to evaluate.")
            record = json.loads(cache.read_text())
            if record["sha256"] != digest:
                raise SystemExit(f"Stale fixture for {name}")
            versions.add((record["model"], record["version"]))
            if len(versions) > 1 or (
                live and versions != {(worker_settings().model, EXTRACTION_VERSION)}
            ):
                raise SystemExit(
                    "Model or extraction version changed. Archive the old results first."
                )
            metrics = score(case, record["page"])
            print(name, dict(metrics), flush=True)
            total.update(metrics)
    print("Model and version", *versions.pop())
    print(dict(total))
    print(f"Character error rate {total['edits'] / total['characters']:.2%}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--live", action="store_true")
    asyncio.run(run(parser.parse_args().live))
