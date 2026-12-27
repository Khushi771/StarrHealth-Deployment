import { adjudicateClaim } from "../server-data.mjs";
import { hash } from "./documents.mjs";

const normalize = (s) =>
  String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "");
const name = (s) =>
  normalize(String(s).replace(/^(mr|mrs|ms|dr|smt|shri)\.?\s+/i, ""));
function similar(a, b) {
  a = name(a);
  b = name(b);
  if (a === b) return true;
  if (!a || !b || a.length > 150 || b.length > 150) return false;
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++)
      next.push(
        Math.min(row[j] + (a[i] === b[j] ? 0 : 1), row[j + 1] + 1, next[j] + 1),
      );
    row = next;
  }
  return row[b.length] / Math.max(a.length, b.length) <= 0.15;
}
function validDate(d) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(d) &&
    Number.isFinite(Date.parse(d)) &&
    new Date(d).toISOString().startsWith(d)
  );
}
function matches(k, a, b) {
  if (k === "patient_name") return similar(a, b);
  if (k === "age") return Math.abs(a - b) <= 1;
  if (k === "diagnosis") return similar(a, b);
  return normalize(a) === normalize(b);
}

export const evalFields = [
  "patient_name",
  "admission_date",
  "discharge_date",
  "diagnosis",
  "total_billed",
];

function duplicates(c, others, pages) {
  const keys = [],
    found = [];
  for (const p of pages.filter((p) => p.document_type === "bill")) {
    const hospital = normalize(p.hospital_name),
      number = normalize(p.bill_number);
    const digest = c.sources[p.page_number - 1]?.digest;
    const identity =
      hospital &&
      number.length >= 4 &&
      /\d/.test(number) &&
      p.total_billed != null &&
      p.discharge_date
        ? hash([hospital, number, p.total_billed, p.discharge_date].join("|"))
        : null;
    keys.push({ digest, identity, page: p.page_number });
    for (const prior of others) {
      if (prior === c || prior.claim_id === c.claim_id) continue;
      const priorKeys = prior.result?.billKeys ?? prior.bill_keys;
      const hit = priorKeys?.find(
        (k) =>
          (digest && k.digest === digest) ||
          (identity && identity === k.identity),
      );
      if (hit)
        found.push({
          page: p.page_number,
          matched_page: hit.page,
          matched_claim_id: prior.claim_id,
          reason:
            hit.digest === digest
              ? "identical_pixels"
              : "hospital_bill_date_amount",
        });
    }
  }
  return { keys, found };
}

// Lab and ID issuers are not evidence of the treating hospital.
function fieldEvidence(k, pages) {
  const priority = ["total_billed", "hospital_name", "bill_number"].includes(k)
    ? "bill"
    : "discharge";
  const candidates = pages.filter(
    (p) =>
      p[k] != null &&
      p[k] !== "" &&
      (k !== "hospital_name" ||
        ["bill", "discharge", "prescription"].includes(p.document_type)),
  );
  const best =
    candidates.find((p) => p.document_type === priority) ??
    (k === "hospital_name"
      ? candidates.find((p) => p.document_type === "discharge")
      : null) ??
    candidates[0];
  const value = best?.[k] ?? null;
  const evidence = candidates.map((p) => ({
    value: p[k],
    page: p.page_number,
    source: p.document_type,
    comparison: matches(k, p[k], value) ? "matched" : "conflict",
  }));
  const conflict = evidence.some((e) => e.comparison === "conflict");
  return {
    value,
    page: best?.page_number ?? null,
    status: !best ? "missing" : conflict ? "conflict" : "verified",
    reason: !best
      ? "No visible evidence"
      : conflict
        ? "Documents disagree"
        : "Source page selected",
    evidence,
  };
}

// Update the current view of older packets without rewriting audit history.
export function currentResult(result) {
  const old = result?.reconciliation?.fields?.hospital_name;
  const pages = result?.extraction?.pages;
  if (
    !old ||
    !pages ||
    !old.evidence?.some((e) => ["other", "id"].includes(e.source))
  )
    return result;
  const hospital = fieldEvidence(
    "hospital_name",
    pages.filter((p) => !p.duplicate_of),
  );
  const reconciliation = result.reconciliation;
  return {
    ...result,
    reconciliation: {
      ...reconciliation,
      fields: { ...reconciliation.fields, hospital_name: hospital },
    },
  };
}

export function reconcile(c, packet, policy, claims) {
  const pages = packet.pages.filter((p) => !p.duplicate_of);
  const fields = {},
    extraction = { ...packet, sources: {} },
    flags = new Set();
  const review = [];
  for (const k of [
    ...evalFields,
    "age",
    "hospital_name",
    "bill_number",
    "procedure",
  ]) {
    fields[k] = fieldEvidence(k, pages);
    const { value, status } = fields[k];
    const conflict = status === "conflict";
    if (conflict && ["age", "patient_name"].includes(k))
      flags.add("name_age_mismatch");
    if ((conflict || status === "missing") && evalFields.includes(k))
      review.push("Verify " + k.replaceAll("_", " "));
    extraction[k] = value;
    extraction.sources[k] = fields[k].page;
  }
  const dates = pages
    .filter(
      (p) =>
        [p.admission_date, p.discharge_date].some((d) => d && !validDate(d)) ||
        (p.admission_date &&
          p.discharge_date &&
          p.admission_date > p.discharge_date),
    )
    .map((p) => p.page_number);
  if (
    dates.length ||
    (extraction.admission_date &&
      extraction.discharge_date &&
      extraction.admission_date > extraction.discharge_date)
  )
    flags.add("impossible_dates");
  const hindi = pages.filter((p) => p.hindi?.unclear).map((p) => p.page_number);
  if (hindi.length) review.push("Verify unclear Hindi text.");
  const total = packet.lines.reduce(
    (s, l) => s + Math.round(l.amount * 100),
    0,
  );
  const diff =
    extraction.total_billed == null
      ? null
      : Math.round(extraction.total_billed * 100) - total;
  if (!packet.lines.length) review.push("No itemized bill.");
  else if (diff !== null && diff !== 0) flags.add("total_mismatch");
  const { keys, found } = duplicates(c, claims.values(), pages);
  if (found.length) flags.add("duplicate_bill");
  const fraud_flags = [...flags];
  const { adjudication, policy_evidence, lineTotal } = adjudicateClaim(
    extraction,
    policy,
    c.network,
    fraud_flags,
  );
  if (review.length) {
    adjudication.review.push(...review);
    adjudication.decision = "query";
    adjudication.reason = adjudication.claim_type + " — " + review.join(". ");
  }
  return {
    policy,
    extraction,
    adjudication,
    policy_evidence,
    line_total: lineTotal,
    fraud_flags,
    billKeys: keys,
    duplicate_bills: found,
    reconciliation: {
      fields,
      requires_review: adjudication.decision === "query",
      billed_minus_lines: diff == null ? null : (diff / 100).toFixed(2),
      impossible_date_pages: dates,
      hindi_review_pages: hindi,
    },
  };
}

export function evalStatus(c) {
  if (c.status !== "ready") return { status: c.status, result: null };
  const { adjudication: a, extraction, fraud_flags } = c.result;
  return {
    status: "ready",
    result: {
      decision: a.decision,
      payable_amount: Number(a.payable_amount),
      claim_type: a.claim_type,
      fields: Object.fromEntries(
        evalFields.map((k) => [k, extraction[k] ?? null]),
      ),
      fraud_flags,
    },
  };
}
