import unittest
from unittest.mock import patch

from app.services.coordinates import page_words, parse_tsv


class CoordinatesTests(unittest.IsolatedAsyncioTestCase):
    def test_words_keep_line_boundaries_and_relative_location(self):
        data = """5 1 1 1 1 1 10 20 30 10 95 Room
5 1 1 1 1 2 50 20 10 10 92 rent
5 1 1 2 1 1 10 50 40 10 80 Doctor
5 1 1 2 1 2 90 10 30 10 99 outside"""
        lines = parse_tsv(data.replace(" ", "\t"), 100, 200)
        self.assertEqual(
            [[w["text"] for w in line] for line in lines], [["Room", "rent"], ["Doctor"]]
        )
        self.assertEqual(
            lines[0][0], dict(text="Room", confidence=95, left=0.1, right=0.4, top=0.1, bottom=0.15)
        )

    async def test_missing_ocr_falls_back(self):
        with patch("app.services.coordinates.locate_words", side_effect=FileNotFoundError):
            self.assertIsNone(await page_words(b"image"))
