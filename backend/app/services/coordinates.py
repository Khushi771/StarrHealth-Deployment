"""Read word locations on demand. These observations never enter claim processing."""

import asyncio
import io
import os
import subprocess

from PIL import Image

TIMEOUT_SECONDS = 15
MAX_PARALLEL_PAGES = 2
_slots = asyncio.Semaphore(MAX_PARALLEL_PAGES)


def parse_tsv(tsv: str, width: int, height: int) -> list[list[dict]]:
    lines = {}
    for row in tsv.splitlines():
        cells = row.split("\t", 11)
        if len(cells) != 12 or cells[0] != "5" or not cells[-1].strip():
            continue
        x, y, w, h = map(int, cells[6:10])
        if not (0 <= x < x + w <= width and 0 <= y < y + h <= height):
            continue
        word = dict(
            text=cells[-1],
            confidence=float(cells[10]),
            left=x / width,
            top=y / height,
            right=(x + w) / width,
            bottom=(y + h) / height,
        )
        lines.setdefault(tuple(cells[1:5]), []).append(word)
    return list(lines.values())


def locate_words(image: bytes, hindi: bool):
    with Image.open(io.BytesIO(image)) as page:
        width, height = page.size
    output = subprocess.run(
        ["tesseract", "stdin", "stdout", "-l", "hin+eng" if hindi else "eng", "--psm", "6", "tsv"],
        input=image,
        capture_output=True,
        check=True,
        timeout=TIMEOUT_SECONDS,
        env={"PATH": os.environ["PATH"], "OMP_THREAD_LIMIT": "1"},
    )
    return parse_tsv(output.stdout.decode(), width, height)


async def page_words(image: bytes, hindi: bool = False):
    async with _slots:
        try:
            return await asyncio.to_thread(locate_words, image, hindi)
        except (OSError, ValueError, subprocess.SubprocessError):
            return None
