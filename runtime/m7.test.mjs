import test from "node:test";
import assert from "node:assert/strict";
import { adjudicateClaim } from "../server-data.mjs";

// Compare otherwise identical admissions immediately before and on the cutoff.
const cases = [
  ["FAMILY", 45, true, "marked", 30000, 50000],
  ["FAMILY", 45, false, "overnight", 50000, 42500],
  ["SMART", 60, false, "same", 50000, 42500],
  ["SMART", 61, false, "same", 45000, 37500],
  ["SENIOR", 70, false, "overnight", 40000, 35000],
  ["SENIOR", 70, false, "same", 40000, 35000],
];

for (const [plan, age, network, stay, before, after] of cases) {
  test(`M7 ${plan} age ${age}, ${stay}, network=${network}`, () => {
    for (const modern of [false, true]) {
      const date = modern ? "2027-01-01" : "2026-12-31";
      const next = modern ? "2027-01-02" : "2027-01-01";
      const marked = stay === "marked";
      const { adjudication: result, policy_evidence: evidence } = adjudicateClaim({
        admission_date: date,
        discharge_date: stay === "same" ? date : next,
        diagnosis: "Dialysis",
        pages: marked ? [
          { document_type: "discharge", stay_label: "day-care" },
          { document_type: "bill", daily_room_rent: 10000 },
        ] : [],
        lines: [{ description: "Doctor fee", category: "doctor", amount: 50000 }],
      }, { plan, age, sum_insured: 300000 }, network);
      const expected = modern ? after : before;
      const expectedVersion = modern ? "starr-2027-01" : "starr-2026";
      assert.equal(result.version, expectedVersion);
      assert.equal(evidence.rules_version, expectedVersion);
      assert.equal(Boolean(evidence.amendment), modern);
      assert.equal(result.claim_type, modern && stay !== "overnight" ? "daycare" : "inpatient");
      assert.equal(Number(result.payable_amount), expected);
      assert.equal(result.decision, expected === 50000 ? "approve" : "partial");
    }
  });
}
