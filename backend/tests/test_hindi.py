import unittest
from unittest.mock import patch

from app.schemas.claim import HindiNote
from app.services.checkpoints import reusable_extraction
from app.services.reconciliation import reconcile
from app.services.rules.engine import adjudicate
from tests.test_m7 import packet


class HindiTests(unittest.TestCase):
    def setUp(self):
        self.claim, self.policy = packet()
        self.note = HindiNote(
            original="डायलिसिस", english="Dialysis", handwritten=True, unclear=False
        )
        self.claim.pages[1].hindi = self.note

    def ruling(self):
        checks = reconcile(self.claim, self.policy)
        self.assertFalse(checks["fraud_flags"])
        return adjudicate(self.claim, self.policy, checks, network=True)

    def test_translation_does_not_control_price(self):
        before = self.ruling()
        self.note.english = "Cataract"
        self.assertEqual(self.ruling(), before)
        self.assertEqual(before["decision"], "approve")

    def test_uncertainty_requires_review_without_fraud(self):
        for change in (
            dict(unclear=True),
            dict(english=None),
            dict(original="नाम [?]"),
            dict(original="English"),
        ):
            with self.subTest(change=change):
                self.claim.pages[1].hindi = self.note.model_copy(update=change)
                ruling = self.ruling()
                self.assertEqual(ruling["decision"], "query")
                self.assertIn("Hindi transcription and translation on page 2", ruling["reason"])

    def test_duplicate_does_not_repeat_warning(self):
        self.note.unclear = True
        self.claim.pages.append(
            self.claim.pages[1].model_copy(update={"duplicate_of": 2, "page_number": 3})
        )
        self.assertEqual(
            reconcile(self.claim, self.policy)["reconciliation"]["hindi_review_pages"], [2]
        )

    @patch("app.services.checkpoints.worker_settings")
    def test_existing_jobs_keep_original_evidence(self, settings):
        settings.return_value.model = "synthetic"
        saved = dict(model="synthetic", extraction_version="pages-v5")
        self.assertIs(reusable_extraction({"checkpoints": {"extraction": saved}}), saved)
