import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PLANS,
  RULES_VERSION,
  adjudicateClaim,
  createSeedClaims,
  renderScan,
} from "./server-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "frontend", "dist");
const port = Number(process.env.PORT || 3000);
const host = "0.0.0.0";

const app = express();
app.use(express.json({ limit: "2mb" }));
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 40, fileSize: 12 * 1024 * 1024 },
});

const claims = createSeedClaims();
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function summarize(c) {
  const r = c.result;
  const review = r?.review;
  const adj = r?.adjudication;
  const fraudFlags = r?.fraud_flags ?? [];
  let reviewStatus = "pending";
  if (c.status === "failed") reviewStatus = "failed";
  else if (c.status !== "ready") reviewStatus = "pending";
  else if (review?.action === "approve") reviewStatus = "approved";
  else if (review?.action === "override") reviewStatus = "overridden";
  else if (review?.action === "request_evidence") reviewStatus = "evidence_requested";
  else if (
    !adj?.decision ||
    adj.decision === "query" ||
    r?.reconciliation?.requires_review ||
    r?.policy_evidence?.requires_review ||
    fraudFlags.length > 0
  ) {
    reviewStatus = "needs_review";
  } else {
    reviewStatus = "awaiting_approval";
  }

  const createdMs = new Date(c.created_at).getTime();
  const startedMs = c.started_at ? new Date(c.started_at).getTime() : null;
  const finishedMs = c.finished_at ? new Date(c.finished_at).getTime() : null;
  const reviewedMs = review?.reviewed_at ? new Date(review.reviewed_at).getTime() : null;

  return {
    claim_id: c.claim_id,
    revision: c.revision,
    policy_number: c.policy_number,
    owner: c.owner,
    status: c.status,
    attempts: c.attempts,
    error: c.error,
    created_at: c.created_at,
    started_at: c.started_at,
    finished_at: c.finished_at,
    final_decision: review?.decision ?? null,
    final_payable_amount: review?.payable_amount != null ? Number(review.payable_amount) : null,
    final_turnaround_seconds:
      review?.decision && reviewedMs ? (reviewedMs - createdMs) / 1000 : null,
    page_count: c.sources.length,
    network: c.network ?? adj?.network ?? null,
    patient_name: r?.extraction?.patient_name ?? null,
    hospital_name: r?.reconciliation?.fields?.hospital_name?.value ?? r?.extraction?.hospital_name ?? null,
    admission_date: r?.extraction?.admission_date ?? null,
    total_billed: r?.extraction?.total_billed != null ? Number(r.extraction.total_billed) : null,
    payable_amount: adj?.payable_amount != null ? Number(adj.payable_amount) : null,
    decision: adj?.decision ?? null,
    claim_type: adj?.claim_type ?? null,
    fraud_flags: fraudFlags,
    saved_steps: c.saved_steps,
    review_status: reviewStatus,
    queue_seconds: startedMs ? (startedMs - createdMs) / 1000 : (Date.now() - createdMs) / 1000,
    processing_seconds:
      startedMs && finishedMs
        ? (finishedMs - startedMs) / 1000
        : startedMs
          ? (Date.now() - startedMs) / 1000
          : null,
    turnaround_seconds:
      c.status === "ready" && finishedMs ? (finishedMs - createdMs) / 1000 : null,
  };
}

function addEvent(c, event) {
  c.events.push({
    event_id: c.nextEventId++,
    occurred_at: new Date().toISOString(),
    attempt: c.attempts,
    ...event,
  });
}

function filterSummaries(query) {
  let list = Array.from(claims.values()).map(summarize);
  for (const key of ["status", "decision", "final_decision", "claim_type", "review_status", "owner"]) {
    if (query[key]) list = list.filter((item) => item[key] === query[key]);
  }
  if (query.network === "true" || query.network === "false") {
    const target = query.network === "true";
    list = list.filter((item) => item.network === target);
  }
  if (query.flagged === "true") list = list.filter((item) => item.fraud_flags.length > 0);
  if (query.flagged === "false") list = list.filter((item) => item.fraud_flags.length === 0);
  if (query.fraud_flag) list = list.filter((item) => item.fraud_flags.includes(query.fraud_flag));
  if (query.unassigned === "true") list = list.filter((item) => item.owner == null);
  if (query.unassigned === "false") list = list.filter((item) => item.owner != null);
  if (query.q && String(query.q).trim()) {
    const needle = String(query.q).trim().toLowerCase();
    list = list.filter((item) =>
      [item.claim_id, item.policy_number, item.patient_name, item.hospital_name]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(needle)),
    );
  }
  return list;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.get("/health", (_req, res) => {
  res.json({ status: "healthy", database: "in-memory", pgvector: "demo" });
});

app.get("/api/session", (_req, res) => {
  res.json({ role: "demo", user: "Demo" });
});

app.post("/api/policies/lookup", (req, res) => {
  const num = req.body?.policy_number;
  if (!num || !VALID_ID.test(String(num))) {
    return res.status(422).json({ detail: "Invalid policy number" });
  }
  const planKey = String(num).endsWith("88") ? "SENIOR" : String(num).endsWith("59") ? "SMART" : "FAMILY";
  const plan = PLANS[planKey];
  res.json({
    policy_number: String(num),
    plan: planKey,
    sum_insured: plan.annualLimit,
    remaining_annual_limit: plan.annualLimit,
    inception_date: "2022-04-01",
    date_of_birth: planKey === "FAMILY" ? "1990-01-01" : "1958-01-01",
  });
});

app.get("/api/claims/metrics/summary", (req, res) => {
  const list = filterSummaries(req.query);
  const count = (fn) => list.filter(fn).length;
  const finalized = list.filter((i) => i.final_decision != null);
  const overridden = count((i) => i.review_status === "overridden");
  const timedReady = list.filter((i) => i.turnaround_seconds != null);
  const queued = list.filter((i) => i.status === "queued");
  const nowMs = Date.now();
  res.json({
    total: list.length,
    queued: queued.length,
    processing: count((i) => i.status === "processing"),
    ready: count((i) => i.status === "ready"),
    failed: count((i) => i.status === "failed"),
    needs_review: count((i) => i.review_status === "needs_review"),
    awaiting_approval: count((i) => i.review_status === "awaiting_approval"),
    flagged: count((i) => i.fraud_flags.length > 0),
    approved: count((i) => i.review_status === "approved"),
    overridden,
    evidence_requested: count((i) => i.review_status === "evidence_requested"),
    override_rate: finalized.length ? overridden / finalized.length : null,
    mean_final_turnaround_seconds: mean(
      list.map((i) => i.final_turnaround_seconds).filter((v) => v != null),
    ),
    timed_ready: timedReady.length,
    mean_queue_seconds: mean(timedReady.map((i) => i.queue_seconds)),
    mean_processing_seconds: mean(timedReady.map((i) => i.processing_seconds).filter((v) => v != null)),
    mean_turnaround_seconds: mean(timedReady.map((i) => i.turnaround_seconds)),
    median_turnaround_seconds: percentile(timedReady.map((i) => i.turnaround_seconds), 0.5),
    p95_turnaround_seconds: percentile(timedReady.map((i) => i.turnaround_seconds), 0.95),
    oldest_queued_seconds: queued.length
      ? Math.max(...queued.map((i) => (nowMs - new Date(i.created_at).getTime()) / 1000))
      : null,
  });
});

app.get("/api/claims/metrics/officers", (_req, res) => {
  const byActor = new Map();
  for (const c of claims.values()) {
    for (const e of c.events) {
      if (e.actor_type !== "officer") continue;
      const key = e.actor_id ?? null;
      if (!byActor.has(key)) {
        byActor.set(key, {
          actor_id: key,
          actions: 0,
          claimSet: new Set(),
          accepted: 0,
          overrides: 0,
          corrections: 0,
          requests: 0,
          timed: 0,
          active_seconds: 0,
        });
      }
      const row = byActor.get(key);
      row.actions += 1;
      row.claimSet.add(c.claim_id);
      if (e.event_type === "approve") row.accepted += 1;
      if (e.event_type === "override") row.overrides += 1;
      if (e.event_type === "correct") row.corrections += 1;
      if (e.event_type === "request_evidence") row.requests += 1;
      if (e.after_state?.active_seconds != null) {
        row.timed += 1;
        row.active_seconds += Number(e.after_state.active_seconds);
      }
    }
  }
  const rows = Array.from(byActor.values())
    .map(({ claimSet, ...rest }) => ({
      ...rest,
      claims: claimSet.size,
      active_seconds: rest.timed ? rest.active_seconds : null,
    }))
    .sort((a, b) => b.actions - a.actions || String(a.actor_id).localeCompare(String(b.actor_id)));
  res.json(rows);
});

app.get("/api/claims", (req, res) => {
  const page = Math.max(1, Number(req.query.page || 1));
  const pageSize = Math.min(100, Math.max(1, Number(req.query.page_size || 10)));
  const sort = String(req.query.sort || "created_at");
  const order = req.query.order === "asc" ? 1 : -1;
  const items = filterSummaries(req.query);
  items.sort((a, b) => {
    const va = a[sort];
    const vb = b[sort];
    if (va == null && vb == null) return a.claim_id.localeCompare(b.claim_id);
    if (va == null) return 1;
    if (vb == null) return -1;
    if (typeof va === "number" && typeof vb === "number") return (va - vb) * order;
    return String(va).localeCompare(String(vb)) * order || a.claim_id.localeCompare(b.claim_id);
  });
  const start = (page - 1) * pageSize;
  res.json({
    total: items.length,
    page,
    page_size: pageSize,
    items: items.slice(start, start + pageSize),
  });
});

function simulateProcessing(claim) {
  setTimeout(() => {
    if (claim.status !== "queued") return;
    claim.status = "processing";
    claim.started_at = new Date().toISOString();
    claim.saved_steps = ["policy"];
    addEvent(claim, {
      event_type: "processing_started",
      actor_type: "system",
      actor_id: "worker",
      reason: "Policy lookup completed; extracting document fields",
      before_state: { status: "queued" },
      after_state: { status: "processing" },
    });
    setTimeout(() => {
      if (claim.status !== "processing") return;
      const planKey = claim.policy_number.endsWith("88") ? "SENIOR" : "FAMILY";
      const policy = {
        policy_number: claim.policy_number,
        plan: planKey,
        sum_insured: PLANS[planKey].annualLimit,
        remaining_annual_limit: PLANS[planKey].annualLimit,
        inception_date: "2022-04-01",
        date_of_birth: "1990-06-15",
      };
      const lines = [
        { category: "room_rent", description: "Single Room Rent (2 days)", amount: 11000, page: 1 },
        { category: "doctor", description: "Attending Physician Fees", amount: 8500, page: 1 },
        { category: "pharmacy", description: "Pharmacy and Medicines", amount: 5500, page: 1 },
      ];
      const extraction = {
        patient_name: "Synthetic Patient",
        age: 36,
        hospital_name: "Uploaded Demo Hospital",
        admission_date: "2026-12-20",
        discharge_date: "2026-12-22",
        diagnosis: "Acute viral fever",
        procedure: "Inpatient observation",
        bill_number: `UPL-${claim.claim_id}`,
        total_billed: 25000,
        pages: claim.sources.map((s, idx) => ({
          page_number: idx + 1,
          document_type: idx === 0 ? "hospital_bill" : "discharge_summary",
          duplicate_of: null,
          patient_name: "Synthetic Patient",
          age: 36,
          hospital_name: "Uploaded Demo Hospital",
          admission_date: "2026-12-20",
          discharge_date: "2026-12-22",
          bill_number: `UPL-${claim.claim_id}`,
          room_type: "Single Room",
          daily_room_rent: 5500,
          total_billed: 25000,
          diagnosis: "Acute viral fever",
          procedure: "Inpatient observation",
          eligibility: [],
        })),
        lines,
        sources: {
          patient_name: 1,
          age: 1,
          hospital_name: 1,
          admission_date: 1,
          discharge_date: 1,
          diagnosis: 1,
          procedure: 1,
          bill_number: 1,
          total_billed: 1,
        },
      };
      const priced = adjudicateClaim(extraction, policy, claim.network, []);
      claim.result = {
        policy,
        extraction,
        reconciliation: {
          fields: {
            patient_name: { value: extraction.patient_name, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.patient_name, page: 1, source: "hospital_bill", comparison: "matched" }] },
            age: { value: 36, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: 36, page: 1, source: "hospital_bill", comparison: "matched" }] },
            hospital_name: { value: extraction.hospital_name, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.hospital_name, page: 1, source: "hospital_bill", comparison: "matched" }] },
            admission_date: { value: extraction.admission_date, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.admission_date, page: 1, source: "hospital_bill", comparison: "matched" }] },
            discharge_date: { value: extraction.discharge_date, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.discharge_date, page: 1, source: "hospital_bill", comparison: "matched" }] },
            diagnosis: { value: extraction.diagnosis, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.diagnosis, page: 1, source: "hospital_bill", comparison: "matched" }] },
            procedure: { value: extraction.procedure, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.procedure, page: 1, source: "hospital_bill", comparison: "matched" }] },
            bill_number: { value: extraction.bill_number, page: 1, status: "verified", reason: "Extracted", evidence: [{ value: extraction.bill_number, page: 1, source: "hospital_bill", comparison: "matched" }] },
            total_billed: { value: 25000, page: 1, status: "verified", reason: "Matches sum of line items", evidence: [{ value: 25000, page: 1, source: "hospital_bill", comparison: "matched" }] },
          },
          requires_review: claim.network == null,
          billed_minus_lines: "0.00",
          impossible_date_pages: [],
          hindi_review_pages: [],
        },
        line_total: priced.lineTotal,
        fraud_flags: [],
        duplicate_bills: [],
        adjudication: priced.adjudication,
        policy_evidence: priced.policy_evidence,
      };
      claim.status = "ready";
      claim.error = null;
      claim.saved_steps = ["extraction", "policy"];
      claim.finished_at = new Date().toISOString();
      claim.revisions.set(claim.revision, structuredClone(claim.result));
      addEvent(claim, {
        event_type: "adjudication_saved",
        actor_type: "system",
        actor_id: "rules_engine",
        reason: `Rules ${RULES_VERSION} computed provisional ruling (demo mode)`,
        before_state: { status: "processing" },
        after_state: {
          status: "ready",
          decision: priced.adjudication.decision,
          payable_amount: priced.adjudication.payable_amount,
        },
      });
    }, 1500);
  }, 1000);
}

app.post("/api/claims/upload", upload.array("files", 40), (req, res) => {
  const claimId = String(req.body?.claim_id || "").trim();
  const policyNumber = String(req.body?.policy_number || "").trim();
  if (!VALID_ID.test(claimId) || !VALID_ID.test(policyNumber)) {
    return res.status(422).json({ detail: "Invalid claim ID or policy number" });
  }
  if (claims.has(claimId)) {
    return res.status(409).json({ detail: "Claim ID already used for different inputs" });
  }
  const files = req.files || [];
  if (!files.length) {
    return res.status(422).json({ detail: "Add at least one document." });
  }
  const networkRaw = req.body?.network;
  const network = networkRaw === "true" ? true : networkRaw === "false" ? false : null;
  const pageAssets = new Map();
  const sources = files.map((file, idx) => {
    const pageNum = idx + 1;
    if (file.mimetype === "image/png" || file.mimetype === "image/jpeg") {
      pageAssets.set(pageNum, { buffer: file.buffer, mime: file.mimetype, words: [] });
    } else {
      pageAssets.set(
        pageNum,
        renderScan({
          hospital: "Uploaded Document",
          title: file.originalname || `DOCUMENT ${pageNum}`,
          pageNumber: pageNum,
          fields: [
            { label: "Claim ID:", value: claimId },
            { label: "Policy Number:", value: policyNumber },
            { label: "File:", value: file.originalname },
            { label: "Size:", value: `${Math.ceil(file.size / 1024)} KiB` },
          ],
          note: "Uploaded PDF Preview",
          noteLines: ["PDF rasterization requires native poppler in production.", "Demo mode shows this structured packet preview."],
        }),
      );
    }
    return { file: file.originalname || `document-${pageNum}`, page: 1 };
  });

  const now = new Date().toISOString();
  const claim = {
    claim_id: claimId,
    revision: 1,
    policy_number: policyNumber,
    owner: null,
    status: "queued",
    attempts: 1,
    error: null,
    created_at: now,
    started_at: null,
    finished_at: null,
    correlation_id: `corr-${claimId.toLowerCase()}-001`,
    network,
    saved_steps: [],
    sources,
    pageAssets,
    result: null,
    revisions: new Map(),
    events: [
      {
        event_id: 1,
        occurred_at: now,
        attempt: 1,
        event_type: "claim_uploaded",
        actor_type: "system",
        actor_id: "intake",
        reason: `Claim packet uploaded (${sources.length} ${sources.length === 1 ? "page" : "pages"})`,
        before_state: null,
        after_state: { status: "queued", policy_number: policyNumber },
      },
    ],
    nextEventId: 2,
    submission: null,
  };
  claims.set(claimId, claim);
  simulateProcessing(claim);
  res.status(202).json({ status_url: `/api/claims/${claimId}` });
});

app.get("/api/claims/:claim_id", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  res.json({
    claim_id: c.claim_id,
    status: c.status,
    error: c.error,
    revision: c.revision,
    result: c.result,
  });
});

app.post("/api/claims/:claim_id/retry", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  if (c.status !== "failed") {
    return res.status(409).json({ detail: "Only failed claims can be retried" });
  }
  c.status = "queued";
  c.error = null;
  c.attempts += 1;
  c.started_at = null;
  c.finished_at = null;
  const actor = req.get("X-Officer-ID") || "Demo";
  addEvent(c, {
    event_type: "claim_retried",
    actor_type: "officer",
    actor_id: actor,
    reason: "Manual retry requested from workbench",
    before_state: { status: "failed" },
    after_state: { status: "queued", attempts: c.attempts },
  });
  simulateProcessing(c);
  res.status(202).json({ status_url: `/api/claims/${c.claim_id}` });
});

app.get("/api/claims/:claim_id/details", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  res.json({
    ...summarize(c),
    result: c.result,
    pages: c.sources.map((src, i) => ({
      ...src,
      page_number: i + 1,
      url: `/api/claims/${encodeURIComponent(c.claim_id)}/pages/${i + 1}`,
    })),
  });
});

app.get("/api/claims/:claim_id/pages/:page_number", (req, res) => {
  const c = claims.get(req.params.claim_id);
  const pageNum = Number(req.params.page_number);
  const asset = c?.pageAssets.get(pageNum);
  if (!asset) return res.status(404).json({ detail: "Unknown claim or page" });
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(asset.mime).send(asset.buffer);
});

app.get("/api/claims/:claim_id/pages/:page_number/words", (req, res) => {
  const c = claims.get(req.params.claim_id);
  const pageNum = Number(req.params.page_number);
  const asset = c?.pageAssets.get(pageNum);
  if (!asset) return res.status(404).json({ detail: "Unknown claim or page" });
  res.json(asset.words || []);
});

app.patch("/api/claims/:claim_id/owner", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const expected = req.body?.expected_owner ?? null;
  const owner = req.body?.owner ?? null;
  if (c.owner !== expected) {
    return res.status(409).json({ detail: "Owner changed. Refresh the claim before assigning it." });
  }
  const prev = c.owner;
  c.owner = owner;
  const actor = req.get("X-Officer-ID") || owner || "Demo";
  addEvent(c, {
    event_type: "owner_assigned",
    actor_type: "officer",
    actor_id: actor,
    reason: owner ? `Assigned to ${owner}` : "Assignment cleared",
    before_state: { owner: prev },
    after_state: { owner },
  });
  res.json({ claim_id: c.claim_id, owner: c.owner });
});

app.patch("/api/claims/:claim_id/network", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c || c.status !== "ready") return res.status(404).json({ detail: "Completed claim not found" });
  const actor = req.get("X-Officer-ID") || "Demo";
  if (req.body?.revision != null && req.body.revision !== c.revision) {
    return res.status(409).json({ detail: "Stale revision. Refresh details." });
  }
  if (c.owner && c.owner !== actor) {
    return res.status(409).json({ detail: "Claim assigned to another officer" });
  }
  if (c.result?.review?.decision) {
    return res.status(409).json({ detail: "This claim has a final decision" });
  }
  const network = req.body?.network;
  if (typeof network !== "boolean") {
    return res.status(422).json({ detail: "Boolean network status required" });
  }
  const prior = c.result.adjudication;
  const priced = adjudicateClaim(c.result.extraction, c.result.policy, network, c.result.fraud_flags);
  c.network = network;
  c.result.previous_adjudication = prior;
  c.result.network_source = "officer";
  c.result.adjudication = priced.adjudication;
  c.result.policy_evidence = priced.policy_evidence;
  c.result.reconciliation.requires_review = c.result.fraud_flags.length > 0;
  c.revision += 1;
  c.revisions.set(c.revision, structuredClone(c.result));
  addEvent(c, {
    event_type: "network_confirmed",
    actor_type: "officer",
    actor_id: actor,
    reason: `Confirmed hospital as ${network ? "in network" : "out of network"}`,
    before_state: { revision: c.revision - 1, network: null },
    after_state: {
      revision: c.revision,
      network,
      payable_amount: priced.adjudication.payable_amount,
    },
  });
  res.json(priced.adjudication);
});

app.post("/api/claims/:claim_id/review", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const officer = req.get("X-Officer-ID");
  if (!officer) return res.status(422).json({ detail: "X-Officer-ID is required" });
  if (c.owner && c.owner !== officer) {
    return res.status(409).json({ detail: "Claim assigned to another officer" });
  }
  const body = req.body || {};
  if (c.status !== "ready" || c.revision !== body.revision) {
    return res.status(409).json({ detail: "Claim unavailable or stale revision. Refresh details." });
  }
  const prior = c.result.review || {};
  if (prior.decision) {
    return res.status(409).json({ detail: "This claim has a final decision" });
  }
  const waiting = prior.action === "request_evidence";
  if (body.action === "resolve_evidence" && !waiting) {
    return res.status(409).json({ detail: "No open evidence request" });
  }
  if (waiting && (body.action === "approve" || body.action === "recalculate")) {
    return res.status(409).json({ detail: "Address the outstanding evidence request first" });
  }

  const beforeRev = c.revision;
  const record = {
    action: body.action,
    reason: String(body.reason || (body.action === "approve" ? "Accepted recommendation" : "")).trim(),
    officer,
    reviewed_at: new Date().toISOString(),
  };
  if (body.active_seconds != null) record.active_seconds = Number(body.active_seconds);

  if (body.action === "approve") {
    record.decision = c.result.adjudication.decision;
    record.payable_amount = c.result.adjudication.payable_amount;
  } else if (body.action === "override") {
    record.decision = body.decision;
    record.payable_amount = Number(body.payable_amount ?? 0).toFixed(2);
  } else if (body.action === "correct" || body.action === "recalculate") {
    const changedFields = [];
    if (Array.isArray(body.changes)) {
      for (const ch of body.changes) {
        if (ch.target === "page") {
          const p = c.result.extraction.pages[ch.index - 1];
          if (p) {
            const val =
              ch.value === null
                ? null
                : ["days", "age", "total_billed", "daily_room_rent"].includes(ch.field)
                  ? Number(ch.value)
                  : ch.value;
            p[ch.field] = val;
            if (ch.field in c.result.extraction) c.result.extraction[ch.field] = val;
            if (c.result.reconciliation.fields[ch.field]) {
              c.result.reconciliation.fields[ch.field].value = val;
            }
            changedFields.push(`page:${ch.index}.${ch.field}`);
          }
        } else if (ch.target === "line") {
          const l = c.result.extraction.lines[ch.index - 1];
          if (l) {
            l[ch.field] = ch.field === "amount" && ch.value != null ? Number(ch.value) : ch.value;
            changedFields.push(`line:${ch.index}.${ch.field}`);
          }
        } else if (ch.target === "eligibility") {
          const p = c.result.extraction.pages[ch.index - 1];
          if (p) {
            p.eligibility = p.eligibility || [];
            const existing = p.eligibility.find((f) => f.field === ch.field);
            if (existing) {
              existing.value = String(ch.value ?? "");
              existing.quote = String(ch.quote ?? "");
            } else {
              p.eligibility.push({
                field: ch.field,
                value: String(ch.value ?? ""),
                quote: String(ch.quote ?? ""),
              });
            }
            changedFields.push(`eligibility:${ch.index}.${ch.field}`);
          }
        }
      }
    }
    const priced = adjudicateClaim(c.result.extraction, c.result.policy, c.network, c.result.fraud_flags);
    c.result.adjudication = priced.adjudication;
    c.result.policy_evidence = priced.policy_evidence;
    c.result.line_total = priced.lineTotal;
    const billedMinusLines = round2(Number(c.result.extraction.total_billed ?? 0) - Number(priced.lineTotal));
    c.result.reconciliation.billed_minus_lines = billedMinusLines.toFixed(2);
    if (changedFields.length) record.changed_fields = changedFields;
  }

  c.result.review = record;
  c.revision += 1;
  c.revisions.set(c.revision, structuredClone(c.result));

  addEvent(c, {
    event_type: body.action,
    actor_type: "officer",
    actor_id: officer,
    reason: record.reason,
    before_state: { revision: beforeRev },
    after_state: {
      revision: c.revision,
      action: body.action,
      ...(record.decision ? { decision: record.decision, payable_amount: record.payable_amount } : {}),
      ...(record.changed_fields ? { changed_fields: record.changed_fields } : {}),
      ...(record.active_seconds != null ? { active_seconds: record.active_seconds } : {}),
    },
  });

  res.json({
    claim_id: c.claim_id,
    revision: c.revision,
    review: record,
    adjudication: c.result.adjudication,
  });
});

app.get("/api/claims/:claim_id/revisions/:revision", (req, res) => {
  const c = claims.get(req.params.claim_id);
  const rev = Number(req.params.revision);
  const snap = c?.revisions.get(rev);
  if (!snap) return res.status(404).json({ detail: "Unknown claim revision" });
  res.json({ claim_id: c.claim_id, revision: rev, result: snap });
});

app.get("/api/claims/:claim_id/audit", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const after = Math.max(0, Number(req.query.after || 0));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
  const matching = c.events.filter((e) => e.event_id > after);
  const slice = matching.slice(0, limit);
  res.json({
    claim_id: c.claim_id,
    correlation_id: c.correlation_id,
    events: slice,
    next_after: matching.length > limit ? slice[slice.length - 1].event_id : null,
  });
});

app.post("/api/claims/:claim_id/chat", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  if (c.status !== "ready" || c.revision !== req.body?.revision) {
    return res.status(409).json({ detail: "Refresh the claim before asking a question." });
  }
  const q = String(req.body?.question || "").toLowerCase();
  const r = c.result;
  const a = r.adjudication;
  const ex = r.extraction;
  const clauses = Object.entries(r.policy_evidence?.clauses || {}).map(([id, text]) => ({
    title: `Clause ${id}`,
    text,
  }));

  if (q.includes("non-network") || q.includes("out of network") || q.includes("what if")) {
    const alt = adjudicateClaim(ex, r.policy, false, r.fraud_flags);
    return res.json({
      answer: `If treated as out-of-network (M7 +15% co-pay, total capped at 30%), the provisional payable amount would be ₹${Number(
        alt.adjudication.payable_amount,
      ).toLocaleString("en-IN")} with a ${Math.round(Number(alt.adjudication.copay_rate) * 100)}% co-pay.`,
      topics: ["network", "copay"],
      mode: "rules",
      sources: [{ page: 1, title: "Bill summary", field: "total_billed", value: ex.total_billed }],
      clauses: clauses.filter((cl) => cl.title === "Clause 6.1"),
    });
  }

  if (q.includes("fraud") || q.includes("alert") || q.includes("flag")) {
    return res.json({
      answer: r.fraud_flags.length
        ? `Recorded fraud signals: ${r.fraud_flags.map((f) => f.replaceAll("_", " ")).join(", ")}. Review the source documents before finalizing.`
        : "No fraud signals are currently recorded for this claim.",
      topics: ["fraud"],
      mode: "local",
      sources: [{ page: 1, title: "Hospital bill", field: "total_billed", value: ex.total_billed }],
      clauses: [],
    });
  }

  if (q.includes("clause") || q.includes("policy")) {
    return res.json({
      answer: `This claim is evaluated under ${a.plan} (${a.version}). Applicable clauses include ${clauses
        .map((cl) => cl.title)
        .join(", ")}.`,
      topics: ["clauses"],
      mode: "rules",
      sources: [],
      clauses,
    });
  }

  if (q.includes("deduct")) {
    const totalDed = round2(a.lines.reduce((s, l) => s + Number(l.deduction), 0));
    const breakdown = a.lines
      .filter((l) => Number(l.deduction) > 0)
      .map((l) => `${l.description}: −₹${Number(l.deduction).toLocaleString("en-IN")}`)
      .join("; ");
    return res.json({
      answer:
        totalDed > 0
          ? `Total deductions are ₹${totalDed.toLocaleString("en-IN")}. ${breakdown}.`
          : "No deductions are applied to this claim.",
      topics: ["deductions"],
      mode: "rules",
      sources: a.lines
        .filter((l) => Number(l.deduction) > 0)
        .slice(0, 3)
        .map((l) => ({
          page: l.page,
          title: l.description,
          field: "charge",
          description: l.description,
          value: Number(l.billed),
        })),
      clauses,
    });
  }

  res.json({
    answer: `${ex.patient_name} (${ex.age}y) at ${ex.hospital_name} for ${ex.diagnosis} (${a.claim_type}, ${a.plan}). Printed bill ₹${Number(
      ex.total_billed,
    ).toLocaleString("en-IN")}; provisional ruling: ${a.decision}${
      a.payable_amount != null ? ` at ₹${Number(a.payable_amount).toLocaleString("en-IN")}` : ""
    }.`,
    topics: ["summary"],
    mode: "local",
    sources: [
      { page: 1, title: "Hospital bill", field: "patient_name", value: ex.patient_name },
      { page: 2, title: "Discharge summary", field: "diagnosis", value: ex.diagnosis },
    ],
    clauses: [],
  });
});

app.get("/api/claims/:claim_id/submission", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c?.submission) return res.status(404).json({ detail: "No core submission" });
  res.json(c.submission);
});

app.post("/api/claims/:claim_id/submission", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const actor = req.get("X-Officer-ID") || "Demo";
  if (!c.result?.review?.decision) {
    return res.status(409).json({ detail: "A finalized officer decision is required" });
  }
  const reqId = `req-${c.claim_id.toLowerCase()}-${Date.now().toString(36)}`;
  const ref = `CORE-2026-${Math.floor(100000 + Math.random() * 899999)}`;
  c.submission = {
    state: "queued",
    revision: c.revision,
    attempts: 1,
    reference: null,
    request_id: reqId,
    error: null,
  };
  addEvent(c, {
    event_type: "core_queued",
    actor_type: "officer",
    actor_id: actor,
    reason: "Decision queued for delivery to core SOAP system (demo)",
    before_state: null,
    after_state: { state: "queued", request_id: reqId, attempts: 1 },
  });
  setTimeout(() => {
    if (!c.submission) return;
    c.submission = {
      state: "accepted",
      revision: c.revision,
      attempts: 1,
      reference: ref,
      request_id: reqId,
      error: null,
      observed: {
        amount: String(c.result.review.payable_amount ?? "0.00"),
        status: "accepted",
        reference: ref,
      },
    };
    addEvent(c, {
      event_type: "core_accepted",
      actor_type: "system",
      actor_id: "core_soap",
      reason: `Core system accepted decision (${ref})`,
      before_state: { state: "queued" },
      after_state: { state: "accepted", reference: ref, attempts: 1 },
    });
  }, 1800);
  res.status(202).json(c.submission);
});

app.post("/api/claims/:claim_id/submission/reconcile", (req, res) => {
  const c = claims.get(req.params.claim_id);
  if (!c?.submission) {
    return res.status(409).json({ detail: "No completed submission available for reconciliation" });
  }
  res.status(202).json(c.submission);
});

// Serve built Vite frontend
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api") && req.path !== "/health") {
      return res.sendFile(path.join(distDir, "index.html"));
    }
    next();
  });
}

app.listen(port, host, () => {
  console.log(`Starr Health workbench listening on http://${host}:${port}`);
});
