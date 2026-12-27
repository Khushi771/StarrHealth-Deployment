import { randomUUID } from "node:crypto";
import { Core } from "./runtime/soap.mjs";
import { openStore } from "./runtime/store.mjs";
import { jobs } from "./runtime/jobs.mjs";
import {
  downloadAll,
  prepare,
  hash,
  invalid,
  MAX_BYTES,
} from "./runtime/documents.mjs";
import { evalStatus, currentResult } from "./runtime/reconcile.mjs";
import express from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { adjudicateClaim } from "./server-data.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.join(__dirname, "frontend", "dist");
const port = Number(process.env.PORT || 3000);
const host = "0.0.0.0";

const app = express();
app.use(express.json({ limit: "2mb" }));
const upload = multer({
  storage: {
    _handleFile(req, file, done) {
      const chunks = [];
      file.stream.on("data", (chunk) => {
        req.packetSize = (req.packetSize || 0) + chunk.length;
        if (req.packetSize <= MAX_BYTES) chunks.push(chunk);
      });
      file.stream.once("end", () =>
        req.packetSize > MAX_BYTES
          ? done(new multer.MulterError("LIMIT_FILE_SIZE"))
          : done(null, { buffer: Buffer.concat(chunks) }),
      );
    },
    _removeFile(req, file, done) {
      delete file.buffer;
      done(null);
    },
  },
  limits: { files: 40, fileSize: MAX_BYTES, fields: 8, fieldSize: 256 },
});

const core = new Core();
const store = await openStore();
const { save, kind, ensureLoaded } = store;
const worker = jobs({
  claims: store.claims,
  save,
  core,
  addEvent,
  getDuplicateCandidates: () => store.getBillKeys(),
});
async function resumePending() {
  const pending = await store.getPendingJobs();
  for (const row of pending) {
    const c = await store.getClaim(row.claim_id);
    if (!c) continue;
    if (["processing", "queued"].includes(c.status)) worker.process(c);
    if (["processing", "queued"].includes(c.submission?.state))
      worker.submit(c, c.submission.sendRequested);
  }
}
if (kind === "local") await resumePending();
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

function round2(n) {
  return Math.round(n * 100) / 100;
}

function addEvent(c, event) {
  c.events.push({
    event_id: c.nextEventId++,
    occurred_at: new Date().toISOString(),
    attempt: c.attempts,
    ...event,
  });
}

app.use("/api", async (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.path === "/session") return next();
  try {
    await ensureLoaded(resumePending);
    next();
  } catch (error) {
    console.error("Failed to initialize claim store:", error);
    res
      .status(503)
      .json({ detail: "Database query failed. Please try again later." });
  }
});

app.get("/health", (_req, res) => {
  res.json({ status: "healthy", database: kind });
});

app.get("/api/session", (_req, res) => {
  res.json({ role: "demo", user: "Demo" });
});

app.post("/api/policies/lookup", async (req, res) => {
  const num = req.body?.policy_number;
  if (!num || !VALID_ID.test(String(num))) {
    return res.status(422).json({ detail: "Invalid policy number" });
  }

  res.json(await core.policy(num));
});
app.get("/api/claims/metrics/summary", async (req, res) => {
  res.json(await store.getMetrics(req.query));
});

app.get("/api/claims/metrics/officers", async (_req, res) => {
  res.json(await store.getOfficerMetrics());
});

app.get("/api/claims", async (req, res) => {
  res.json(await store.listClaims(req.query));
});

async function intake(req, res, evaluation) {
  const {
    claim_id: claimId,
    policy_number: policyNumber,
    network: raw,
  } = req.body ?? {};
  if (!evaluation && !req.files?.length) invalid();
  if (
    ![claimId, policyNumber].every(
      (x) => typeof x === "string" && VALID_ID.test(x),
    )
  )
    invalid("Invalid claim or policy number");
  if (evaluation && typeof raw !== "boolean")
    invalid("Boolean network required");
  const network = evaluation
    ? raw
    : raw === "true"
      ? true
      : raw === "false"
        ? false
        : null;
  const files = evaluation ? await downloadAll(req.body.files) : req.files;
  const digest = hash(
    JSON.stringify([policyNumber, network, files.map((f) => hash(f.buffer))]),
  );
  const status_url =
    (evaluation ? "/api/eval/claims/" : "/api/claims/") + claimId;
  const existing = await store.getSummary(claimId);
  if (existing) {
    if (existing.digest !== digest) invalid("Claim ID conflict", 409);
    return res.status(202).json({ status_url });
  }
  const { sources, pageAssets } = await prepare(files);
  sources.forEach((s, i) => (s.digest = pageAssets.get(i + 1).digest));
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

  claim.digest = digest;
  try {
    await save(claim);
  } catch (e) {
    store.cacheDelete(claimId);
    throw e;
  }
  worker.process(claim);
  res.status(202).json({ status_url });
}
app.post("/api/claims/upload", upload.array("files", 40), (req, res) =>
  intake(req, res, false),
);
if (["true", "1"].includes(process.env.ENABLE_EVAL)) {
  app.post("/api/eval/claims", (req, res) => intake(req, res, true));
  app.get("/api/eval/claims/:id", async (req, res) => {
    const claim = await store.getClaim(req.params.id);
    if (!claim) invalid("Unknown claim", 404);
    res.json(evalStatus(claim));
  });
}
app.get("/api/claims/:claim_id", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  res.json({
    claim_id: c.claim_id,
    status: c.status,
    error: c.error,
    revision: c.revision,
    result: currentResult(c.result),
  });
});

app.post("/api/claims/:claim_id/retry", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  if (c.status !== "failed") {
    return res
      .status(409)
      .json({ detail: "Only failed claims can be retried" });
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
  await save(c);
  worker.process(c);
  res.status(202).json({ status_url: `/api/claims/${c.claim_id}` });
});

app.get("/api/claims/:claim_id/details", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  res.json({
    ...store.summarizeClaim(c),
    result: currentResult(c.result),
    pages: c.sources.map((src, i) => ({
      ...src,
      page_number: i + 1,
      url: `/api/claims/${encodeURIComponent(c.claim_id)}/pages/${i + 1}`,
    })),
  });
});

app.get("/api/claims/:claim_id/pages/:page_number", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  const pageNum = Number(req.params.page_number);
  const asset = c?.pageAssets.get(pageNum);
  if (!asset) return res.status(404).json({ detail: "Unknown claim or page" });
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.type(asset.mime).send(asset.buffer);
});

app.get("/api/claims/:claim_id/pages/:page_number/words", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  const pageNum = Number(req.params.page_number);
  const asset = c?.pageAssets.get(pageNum);
  if (!asset) return res.status(404).json({ detail: "Unknown claim or page" });
  res.json(asset.words || []);
});

app.patch("/api/claims/:claim_id/owner", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const expected = req.body?.expected_owner ?? null;
  const owner = req.body?.owner ?? null;
  if (c.owner !== expected) {
    return res.status(409).json({
      detail: "Owner changed. Refresh the claim before assigning it.",
    });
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
  await save(c);
  res.json({ claim_id: c.claim_id, owner: c.owner });
});

app.patch("/api/claims/:claim_id/network", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c || c.status !== "ready")
    return res.status(404).json({ detail: "Completed claim not found" });
  const actor = req.get("X-Officer-ID") || "Demo";
  if (req.body?.revision != null && req.body.revision !== c.revision) {
    return res.status(409).json({ detail: "Stale revision. Refresh details." });
  }
  if (c.owner && c.owner !== actor) {
    return res
      .status(409)
      .json({ detail: "Claim assigned to another officer" });
  }
  if (c.result?.review?.decision) {
    return res.status(409).json({ detail: "This claim has a final decision" });
  }
  const network = req.body?.network;
  if (typeof network !== "boolean") {
    return res.status(422).json({ detail: "Boolean network status required" });
  }
  const prior = c.result.adjudication;
  const priced = adjudicateClaim(
    c.result.extraction,
    c.result.policy,
    network,
    c.result.fraud_flags,
  );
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
      rules_version: priced.adjudication.version,
      payable_amount: priced.adjudication.payable_amount,
    },
  });
  await save(c);
  res.json(priced.adjudication);
});

app.post("/api/claims/:claim_id/review", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const officer = req.get("X-Officer-ID");
  if (!officer)
    return res.status(422).json({ detail: "X-Officer-ID is required" });
  if (c.owner && c.owner !== officer) {
    return res
      .status(409)
      .json({ detail: "Claim assigned to another officer" });
  }
  const body = req.body || {};
  if (c.status !== "ready" || c.revision !== body.revision) {
    return res.status(409).json({
      detail: "Claim unavailable or stale revision. Refresh details.",
    });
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
    return res
      .status(409)
      .json({ detail: "Address the outstanding evidence request first" });
  }

  const beforeRev = c.revision;
  const record = {
    action: body.action,
    reason: String(
      body.reason ||
        (body.action === "approve" ? "Accepted recommendation" : ""),
    ).trim(),
    officer,
    reviewed_at: new Date().toISOString(),
  };
  if (body.active_seconds != null)
    record.active_seconds = Number(body.active_seconds);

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
                : ["days", "age", "total_billed", "daily_room_rent"].includes(
                      ch.field,
                    )
                  ? Number(ch.value)
                  : ch.value;
            p[ch.field] = val;
            if (ch.field in c.result.extraction)
              c.result.extraction[ch.field] = val;
            if (c.result.reconciliation.fields[ch.field]) {
              c.result.reconciliation.fields[ch.field].value = val;
            }
            changedFields.push(`page:${ch.index}.${ch.field}`);
          }
        } else if (ch.target === "line") {
          const l = c.result.extraction.lines[ch.index - 1];
          if (l) {
            l[ch.field] =
              ch.field === "amount" && ch.value != null
                ? Number(ch.value)
                : ch.value;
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
    const priced = adjudicateClaim(
      c.result.extraction,
      c.result.policy,
      c.network,
      c.result.fraud_flags,
    );
    c.result.adjudication = priced.adjudication;
    c.result.policy_evidence = priced.policy_evidence;
    c.result.line_total = priced.lineTotal;
    const billedMinusLines = round2(
      Number(c.result.extraction.total_billed ?? 0) - Number(priced.lineTotal),
    );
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
      ...(c.result?.adjudication?.version
        ? { rules_version: c.result.adjudication.version }
        : {}),
      ...(record.decision
        ? { decision: record.decision, payable_amount: record.payable_amount }
        : {}),
      ...(record.changed_fields
        ? { changed_fields: record.changed_fields }
        : {}),
      ...(record.active_seconds != null
        ? { active_seconds: record.active_seconds }
        : {}),
    },
  });

  await save(c);
  res.json({
    claim_id: c.claim_id,
    revision: c.revision,
    review: record,
    adjudication: c.result.adjudication,
  });
});

app.get("/api/claims/:claim_id/revisions/:revision", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  const rev = Number(req.params.revision);
  const snap = c?.revisions.get(rev);
  if (!snap) return res.status(404).json({ detail: "Unknown claim revision" });
  res.json({ claim_id: c.claim_id, revision: rev, result: snap });
});

app.get("/api/claims/:claim_id/audit", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  const after = Math.max(0, Number(req.query.after || 0));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
  const matching = c.events.filter((e) => e.event_id > after);
  const slice = matching.slice(0, limit);
  res.json({
    claim_id: c.claim_id,
    correlation_id: c.correlation_id,
    events: slice,
    next_after:
      matching.length > limit ? slice[slice.length - 1].event_id : null,
  });
});

app.post("/api/claims/:claim_id/chat", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) return res.status(404).json({ detail: "Unknown claim" });
  if (c.status !== "ready" || c.revision !== req.body?.revision) {
    return res
      .status(409)
      .json({ detail: "Refresh the claim before asking a question." });
  }
  const q = String(req.body?.question || "").toLowerCase();
  const r = c.result;
  const a = r.adjudication;
  const ex = r.extraction;
  const clauses = Object.entries(r.policy_evidence?.clauses || {}).map(
    ([id, text]) => ({
      title: `Clause ${id}`,
      text,
    }),
  );

  if (
    q.includes("non-network") ||
    q.includes("out of network") ||
    q.includes("what if")
  ) {
    const alt = adjudicateClaim(ex, r.policy, false, r.fraud_flags);
    return res.json({
      answer: `If treated as out-of-network under the rules on the admission date, the provisional payable amount would be ₹${Number(
        alt.adjudication.payable_amount,
      ).toLocaleString(
        "en-IN",
      )} with a ${Math.round(Number(alt.adjudication.copay_rate) * 100)}% co-pay.`,
      topics: ["network", "copay"],
      mode: "rules",
      sources: [
        {
          page: 1,
          title: "Bill summary",
          field: "total_billed",
          value: ex.total_billed,
        },
      ],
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
      sources: [
        {
          page: 1,
          title: "Hospital bill",
          field: "total_billed",
          value: ex.total_billed,
        },
      ],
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
    const totalDed = round2(
      a.lines.reduce((s, l) => s + Number(l.deduction), 0),
    );
    const breakdown = a.lines
      .filter((l) => Number(l.deduction) > 0)
      .map(
        (l) =>
          `${l.description}: −₹${Number(l.deduction).toLocaleString("en-IN")}`,
      )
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
      a.payable_amount != null
        ? ` at ₹${Number(a.payable_amount).toLocaleString("en-IN")}`
        : ""
    }.`,
    topics: ["summary"],
    mode: "local",
    sources: [
      {
        page: 1,
        title: "Hospital bill",
        field: "patient_name",
        value: ex.patient_name,
      },
      {
        page: 2,
        title: "Discharge summary",
        field: "diagnosis",
        value: ex.diagnosis,
      },
    ],
    clauses: [],
  });
});

app.get("/api/claims/:claim_id/submission", async (req, res) => {
  const c = await store.getClaim(req.params.claim_id);
  if (!c?.submission)
    return res.status(404).json({ detail: "No core submission" });
  res.json(c.submission);
});

async function submit(req, res, send) {
  const c = await store.getClaim(req.params.claim_id);
  if (!c) invalid("Unknown claim", 404);
  const actor = req.get("X-Officer-ID");
  if (!actor || actor !== c.owner) invalid("Assignment required", 403);
  const review = c.result?.review;
  if (
    !["approve", "partial", "reject"].includes(review?.decision) ||
    review.payable_amount == null ||
    !Number.isFinite(Number(review.payable_amount)) ||
    Number(review.payable_amount) < 0
  )
    invalid("Finalize a payable decision first", 409);
  if (send && c.submission) return res.status(202).json(c.submission);
  if (!send && !c.submission) invalid("Missing submission", 409);
  if (!send && ["queued", "processing"].includes(c.submission.state))
    return res.status(202).json(c.submission);
  c.submission ??= {
    revision: c.revision,
    request_id: randomUUID(),
    attempts: 0,
    sends: 0,
    reference: null,
  };
  c.submission.sendRequested = send;
  c.submission.state = "queued";
  addEvent(c, {
    event_type: "core_queued",
    actor_type: "officer",
    actor_id: actor,
    reason: send ? "Submit decision" : "Reconcile only",
  });
  await save(c);
  worker.submit(c, send);
  res.status(202).json(c.submission);
}
app.post("/api/claims/:claim_id/submission", (req, res) =>
  submit(req, res, true),
);
app.post("/api/claims/:claim_id/submission/reconcile", (req, res) =>
  submit(req, res, false),
);
app.use((err, req, res, next) => {
  const isDbError =
    err?.message === "Database query failed. Please try again later.";
  const code =
    err instanceof multer.MulterError
      ? 413
      : isDbError
        ? 503
        : err.status || 502;
  res.status(code).json({
    detail:
      code < 500 || isDbError ? err.message : "Processing service unavailable",
  });
});
// Serve built Vite frontend
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (
      req.method === "GET" &&
      !req.path.startsWith("/api") &&
      req.path !== "/health"
    ) {
      return res.sendFile(path.join(distDir, "index.html"));
    }
    next();
  });
}

export const server = app.listen(port, host, () => {
  console.log(`Starr Health workbench listening on http://${host}:${port}`);
});

