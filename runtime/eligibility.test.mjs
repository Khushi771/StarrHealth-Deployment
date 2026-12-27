import test from "node:test";
import assert from "node:assert/strict";
import { adjudicateClaim } from "../server-data.mjs";

function makeExtraction(overrides = {}) {
  return {
    admission_date: "2027-01-10",
    discharge_date: "2027-01-10",
    diagnosis: "Cataract",
    procedure: "Phacoemulsification with IOL",
    total_billed: 50000,
    pages: [{ page_number: 1, document_type: "discharge", eligibility: [] }],
    lines: [{ page: 1, description: "Surgery package", category: "surgeon", amount: 50000 }],
    ...overrides,
  };
}

test("Clause 3.2 rejects day-care cataract within 24-month specific waiting period", () => {
  const { adjudication, policy_evidence } = adjudicateClaim(
    makeExtraction(),
    { plan: "FAMILY", age: 50, sum_insured: 500000, first_policy_start_date: "2025-06-01" },
    true,
  );
  assert.equal(adjudication.claim_type, "daycare");
  assert.equal(adjudication.decision, "reject");
  assert.equal(adjudication.payable_amount, "0.00");
  assert.match(adjudication.reason, /daycare/);
  assert.match(adjudication.reason, /Clause 3\.2/);
  assert.ok(policy_evidence.clauses["3.2"]);
  assert.deepEqual(policy_evidence.line_clauses["line:1"], ["3.2"]);
  assert.equal(policy_evidence.findings[0].clause, "3.2");
});

test("Clause 3.2 rejects day-care kidney stones (lithotripsy) within 24 months", () => {
  const { adjudication } = adjudicateClaim(
    makeExtraction({
      diagnosis: "Renal calculus",
      procedure: "ESWL lithotripsy",
    }),
    { plan: "FAMILY", age: 45, sum_insured: 500000, first_policy_start_date: "2025-01-11" },
    false,
  );
  assert.equal(adjudication.claim_type, "daycare");
  assert.equal(adjudication.decision, "reject");
  assert.equal(adjudication.payable_amount, "0.00");
  assert.match(adjudication.reason, /Clause 3\.2/);
});

test("Clause 3.2 pays on exact 24-month boundary and honors continuous_from portability", () => {
  // Exact 24 months boundary (matches CLM016 behavior)
  const exact = adjudicateClaim(
    makeExtraction({ admission_date: "2026-10-16", discharge_date: "2026-10-16" }),
    { plan: "SMART", age: 50, sum_insured: 500000, first_policy_start_date: "2024-10-16" },
    true,
  );
  assert.equal(exact.adjudication.decision, "partial");
  assert.equal(exact.adjudication.payable_amount, "40000.00");

  // Portability fact continuous_from overrides recent policy start date
  const portable = adjudicateClaim(
    makeExtraction({
      pages: [
        {
          page_number: 1,
          document_type: "discharge",
          eligibility: [
            { field: "continuous_from", value: "2023-01-01", quote: "Continuous from 2023-01-01" },
          ],
        },
      ],
    }),
    { plan: "FAMILY", age: 50, sum_insured: 500000, first_policy_start_date: "2026-06-01" },
    true,
  );
  assert.equal(portable.adjudication.claim_type, "daycare");
  assert.equal(portable.adjudication.decision, "partial");
  assert.equal(portable.adjudication.payable_amount, "35000.00");
});

test("Clause 3.2 covers remaining listed conditions (inguinal hernia, knee replacement, hysterectomy)", () => {
  for (const diagnosis of ["Inguinal hernia", "Knee replacement", "Hysterectomy"]) {
    const { adjudication } = adjudicateClaim(
      makeExtraction({ diagnosis, procedure: null, discharge_date: "2027-01-12" }),
      { plan: "FAMILY", age: 40, sum_insured: 500000, first_policy_start_date: "2025-07-01" },
      true,
    );
    assert.equal(adjudication.decision, "reject", diagnosis);
    assert.equal(adjudication.payable_amount, "0.00", diagnosis);
    assert.match(adjudication.reason, /Clause 3\.2/, diagnosis);
  }
});

test("Clause 3.1 rejects illness within 30 days and waives waiting period for accidents", () => {
  const illness = adjudicateClaim(
    makeExtraction({
      admission_date: "2027-01-20",
      discharge_date: "2027-01-22",
      diagnosis: "Dengue fever",
      procedure: null,
    }),
    { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2027-01-01" },
    true,
  );
  assert.equal(illness.adjudication.decision, "reject");
  assert.equal(illness.adjudication.payable_amount, "0.00");
  assert.match(illness.adjudication.reason, /Clause 3\.1/);

  // Exact day 30 is payable
  const day30 = adjudicateClaim(
    makeExtraction({
      admission_date: "2027-01-31",
      discharge_date: "2027-02-02",
      diagnosis: "Dengue fever",
      procedure: null,
    }),
    { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2027-01-01" },
    true,
  );
  assert.equal(day30.adjudication.decision, "approve");
  assert.equal(day30.adjudication.payable_amount, "50000.00");

  // Accident waives Clause 3.1
  const accident = adjudicateClaim(
    makeExtraction({
      admission_date: "2027-01-05",
      discharge_date: "2027-01-07",
      diagnosis: "Fracture of radius",
      procedure: "ORIF",
      pages: [
        {
          page_number: 1,
          document_type: "discharge",
          eligibility: [{ field: "accident", value: "true", quote: "Road traffic accident" }],
        },
      ],
    }),
    { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2027-01-01" },
    true,
  );
  assert.equal(accident.adjudication.decision, "approve");
  assert.equal(accident.adjudication.payable_amount, "50000.00");
});

test("Clause 5.2 rejects cosmetic treatment, self-inflicted injury, and treatment outside India", () => {
  for (const field of ["cosmetic_treatment", "self_inflicted", "outside_india"]) {
    const { adjudication, policy_evidence } = adjudicateClaim(
      makeExtraction({
        diagnosis: "Elective procedure",
        procedure: null,
        pages: [
          {
            page_number: 1,
            document_type: "discharge",
            eligibility: [{ field, value: "true", quote: `Explicit ${field}` }],
          },
        ],
      }),
      { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2020-01-01" },
      true,
    );
    assert.equal(adjudication.decision, "reject", field);
    assert.equal(adjudication.payable_amount, "0.00", field);
    assert.match(adjudication.reason, /Clause 5\.2/, field);
    assert.ok(policy_evidence.clauses["5.2"], field);
  }

  // Explicit false does NOT exclude even when diagnosis text mentions rhinoplasty
  const negated = adjudicateClaim(
    makeExtraction({
      diagnosis: "Septal repair (no cosmetic surgery)",
      procedure: null,
      pages: [
        {
          page_number: 1,
          document_type: "discharge",
          eligibility: [{ field: "cosmetic_treatment", value: "false", quote: "Not cosmetic" }],
        },
      ],
    }),
    { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2020-01-01" },
    true,
  );
  assert.equal(negated.adjudication.decision, "approve");
  assert.equal(negated.adjudication.payable_amount, "50000.00");

  // Conflicting true/false facts send to officer review instead of silent reject
  const conflict = adjudicateClaim(
    makeExtraction({
      diagnosis: "Reconstructive surgery",
      procedure: null,
      pages: [
        {
          page_number: 1,
          document_type: "discharge",
          eligibility: [{ field: "cosmetic_treatment", value: "true", quote: "Cosmetic" }],
        },
        {
          page_number: 2,
          document_type: "bill",
          eligibility: [{ field: "cosmetic_treatment", value: "false", quote: "Not cosmetic" }],
        },
      ],
    }),
    { plan: "FAMILY", age: 35, sum_insured: 500000, first_policy_start_date: "2020-01-01" },
    true,
  );
  assert.equal(conflict.adjudication.decision, "query");
  assert.equal(conflict.policy_evidence.requires_review, true);
});
