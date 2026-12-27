import unittest

from evaluations.hindi import normalize, score


class HindiBenchmarkTests(unittest.TestCase):
    def test_normalization_preserves_digits_and_vowels(self):
        self.assertEqual(normalize("  दिन\n २ "), "दिन २")
        self.assertNotEqual(normalize("दिन २"), normalize("दीन 2"))

    def test_missing_transcript_counts_against_score(self):
        case = dict(text="नाम", type="id", terms=["name"])
        result = score(case, {})
        self.assertEqual(result["edits"], result["characters"])
        self.assertEqual(result["language"], 0)
        self.assertEqual(result["matched_terms"], 0)

    def test_english_control_rejects_hindi_false_positive(self):
        case = dict(text="Test", type="id", terms=[])
        self.assertEqual(score(case, {"hindi": {"original": "नाम"}})["language"], 0)
