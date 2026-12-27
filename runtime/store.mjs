import pg from "pg";
import fs from "node:fs/promises";
import path from "node:path";
import { serialize, deserialize } from "node:v8";
import { currentResult } from "./reconcile.mjs";

// Storage priority:
//   1. Cloud SQL structured env vars (SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME)
//   2. DATABASE_URL if explicitly configured
//   3. Local directory fallback (CLAIM_DIR, default ".claims")

export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_CACHE_LIMIT = 8;
export const DEFAULT_BACKFILL_BATCH = 5;

const SORT_COLUMNS = {
  claim_id: "claim_id",
  revision: "revision",
  policy_number: "policy_number",
  owner: "owner",
  status: "status",
  attempts: "attempts",
  created_at: "created_at",
  started_at: "started_at",
  finished_at: "finished_at",
  final_decision: "final_decision",
  final_payable_amount: "final_payable_amount",
  final_turnaround_seconds: "final_turnaround_seconds",
  page_count: "page_count",
  network: "network",
  patient_name: "patient_name",
  hospital_name: "hospital_name",
  admission_date: "admission_date",
  total_billed: "total_billed",
  payable_amount: "payable_amount",
  decision: "decision",
  claim_type: "claim_type",
  review_status: "review_status",
  queue_seconds: "queue_seconds",
  processing_seconds: "processing_seconds",
  turnaround_seconds: "turnaround_seconds",
};

const SUMMARY_COLUMNS = [
  "claim_id",
  "revision",
  "policy_number",
  "owner",
  "status",
  "submission_state",
  "submission_send_requested",
  "attempts",
  "error",
  "digest",
  "created_at",
  "started_at",
  "finished_at",
  "reviewed_at",
  "final_decision",
  "final_payable_amount",
  "final_turnaround_seconds",
  "page_count",
  "network",
  "patient_name",
  "hospital_name",
  "admission_date",
  "total_billed",
  "payable_amount",
  "decision",
  "claim_type",
  "fraud_flags",
  "saved_steps",
  "review_status",
  "queue_seconds",
  "processing_seconds",
  "turnaround_seconds",
  "bill_keys",
  "officer_events",
  "updated_at",
];

const CREATE_SUMMARIES_SQL = `
CREATE TABLE IF NOT EXISTS starr_summaries (
  claim_id text PRIMARY KEY,
  revision integer NOT NULL DEFAULT 1,
  policy_number text NOT NULL,
  owner text,
  status text NOT NULL,
  submission_state text,
  submission_send_requested boolean,
  attempts integer NOT NULL DEFAULT 1,
  error text,
  digest text,
  created_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  reviewed_at timestamptz,
  final_decision text,
  final_payable_amount double precision,
  final_turnaround_seconds double precision,
  page_count integer NOT NULL DEFAULT 0,
  network boolean,
  patient_name text,
  hospital_name text,
  admission_date text,
  total_billed double precision,
  payable_amount double precision,
  decision text,
  claim_type text,
  fraud_flags jsonb NOT NULL DEFAULT '[]'::jsonb,
  saved_steps jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_status text NOT NULL,
  queue_seconds double precision,
  processing_seconds double precision,
  turnaround_seconds double precision,
  bill_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  officer_events jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

const SUMMARY_PLACEHOLDERS = SUMMARY_COLUMNS.map((_, i) => `$${i + 1}`).join(
  ", ",
);
const SUMMARY_UPDATE_SET = SUMMARY_COLUMNS.filter((c) => c !== "claim_id")
  .map((c) => `${c} = EXCLUDED.${c}`)
  .join(", ");

const UPSERT_SUMMARY_SQL = `INSERT INTO starr_summaries (${SUMMARY_COLUMNS.join(", ")}) VALUES (${SUMMARY_PLACEHOLDERS}) ON CONFLICT (claim_id) DO UPDATE SET ${SUMMARY_UPDATE_SET}`;
const INSERT_MISSING_SUMMARY_SQL = `INSERT INTO starr_summaries (${SUMMARY_COLUMNS.join(", ")}) VALUES (${SUMMARY_PLACEHOLDERS}) ON CONFLICT (claim_id) DO NOTHING`;

const TRANSIENT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "57P01",
  "57P02",
  "57P03",
  "53300",
  "53400",
  "40001",
  "40P01",
]);

function isTransientError(error) {
  if (!error) return false;
  if (error.code && TRANSIENT_CODES.has(String(error.code))) return true;
  const msg = String(error.message || "");
  return /connection terminated|query read timeout|connection timeout|timed out/i.test(
    msg,
  );
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRetry(
  fn,
  { maxRetries = 3, baseDelayMs = 150, sleep = defaultSleep } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= maxRetries || !isTransientError(error)) break;
      const jitter = Math.floor(Math.random() * 50);
      await sleep(baseDelayMs * 2 ** (attempt - 1) + jitter);
    }
  }
  console.error("Database operation failed:", lastError?.code || lastError?.message || "unknown");
  throw new Error("Database query failed. Please try again later.", {
    cause: lastError,
  });
}

function toIso(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(value);
}

function toNum(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function buildSummary(c) {
  const r = currentResult(c.result);
  const review = r?.review;
  const adj = r?.adjudication;
  const fraudFlags = Array.isArray(r?.fraud_flags) ? r.fraud_flags : [];

  let reviewStatus = "pending";
  if (c.status === "failed") reviewStatus = "failed";
  else if (c.status !== "ready") reviewStatus = "pending";
  else if (review?.action === "approve") reviewStatus = "approved";
  else if (review?.action === "override") reviewStatus = "overridden";
  else if (review?.action === "request_evidence")
    reviewStatus = "evidence_requested";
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

  const createdAt = toIso(c.created_at) ?? new Date(0).toISOString();
  const startedAt = toIso(c.started_at);
  const finishedAt = toIso(c.finished_at);
  const reviewedAt = toIso(review?.reviewed_at);

  const createdMs = new Date(createdAt).getTime();
  const startedMs = startedAt ? new Date(startedAt).getTime() : null;
  const finishedMs = finishedAt ? new Date(finishedAt).getTime() : null;
  const reviewedMs = reviewedAt ? new Date(reviewedAt).getTime() : null;

  const billKeys = Array.isArray(r?.billKeys)
    ? r.billKeys.map((k) => ({
        digest: k.digest ?? null,
        identity: k.identity ?? null,
        page: Number(k.page ?? 0),
      }))
    : [];

  const officerEvents = Array.isArray(c.events)
    ? c.events
        .filter((e) => e?.actor_type === "officer")
        .map((e) => ({
          event_type: e.event_type,
          actor_id: e.actor_id ?? null,
          active_seconds:
            e.after_state?.active_seconds != null
              ? Number(e.after_state.active_seconds)
              : null,
        }))
    : [];

  return {
    claim_id: c.claim_id,
    revision: Number(c.revision ?? 1),
    policy_number: String(c.policy_number ?? ""),
    owner: c.owner ?? null,
    status: c.status,
    submission_state: c.submission?.state ?? null,
    submission_send_requested:
      c.submission?.sendRequested != null
        ? Boolean(c.submission.sendRequested)
        : null,
    attempts: Number(c.attempts ?? 1),
    error: c.error ?? null,
    digest: c.digest ?? null,
    created_at: createdAt,
    started_at: startedAt,
    finished_at: finishedAt,
    reviewed_at: reviewedAt,
    final_decision: review?.decision ?? null,
    final_payable_amount:
      review?.payable_amount != null ? Number(review.payable_amount) : null,
    final_turnaround_seconds:
      review?.decision && reviewedMs != null
        ? (reviewedMs - createdMs) / 1000
        : null,
    page_count: Array.isArray(c.sources) ? c.sources.length : 0,
    network: c.network ?? adj?.network ?? null,
    patient_name: r?.extraction?.patient_name ?? null,
    hospital_name:
      r?.reconciliation?.fields?.hospital_name?.value ??
      r?.extraction?.hospital_name ??
      null,
    admission_date: r?.extraction?.admission_date ?? null,
    total_billed:
      r?.extraction?.total_billed != null
        ? Number(r.extraction.total_billed)
        : null,
    payable_amount:
      adj?.payable_amount != null ? Number(adj.payable_amount) : null,
    decision: adj?.decision ?? null,
    claim_type: adj?.claim_type ?? null,
    fraud_flags: fraudFlags,
    saved_steps: Array.isArray(c.saved_steps) ? c.saved_steps : [],
    review_status: reviewStatus,
    queue_seconds:
      startedMs != null ? (startedMs - createdMs) / 1000 : null,
    processing_seconds:
      startedMs != null && finishedMs != null
        ? (finishedMs - startedMs) / 1000
        : null,
    turnaround_seconds:
      c.status === "ready" && finishedMs != null
        ? (finishedMs - createdMs) / 1000
        : null,
    bill_keys: billKeys,
    officer_events: officerEvents,
    updated_at: new Date().toISOString(),
  };
}

function summaryValues(s) {
  return [
    s.claim_id,
    s.revision,
    s.policy_number,
    s.owner,
    s.status,
    s.submission_state,
    s.submission_send_requested,
    s.attempts,
    s.error,
    s.digest,
    s.created_at,
    s.started_at,
    s.finished_at,
    s.reviewed_at,
    s.final_decision,
    s.final_payable_amount,
    s.final_turnaround_seconds,
    s.page_count,
    s.network,
    s.patient_name,
    s.hospital_name,
    s.admission_date,
    s.total_billed,
    s.payable_amount,
    s.decision,
    s.claim_type,
    JSON.stringify(s.fraud_flags),
    JSON.stringify(s.saved_steps),
    s.review_status,
    s.queue_seconds,
    s.processing_seconds,
    s.turnaround_seconds,
    JSON.stringify(s.bill_keys),
    JSON.stringify(s.officer_events),
    s.updated_at,
  ];
}

export function formatSummaryRow(row, nowMs = Date.now()) {
  const createdAt = toIso(row.created_at);
  const startedAt = toIso(row.started_at);
  const finishedAt = toIso(row.finished_at);
  const createdMs = new Date(createdAt).getTime();
  const startedMs = startedAt ? new Date(startedAt).getTime() : null;
  const finishedMs = finishedAt ? new Date(finishedAt).getTime() : null;

  return {
    claim_id: row.claim_id,
    revision: Number(row.revision),
    policy_number: row.policy_number,
    owner: row.owner ?? null,
    status: row.status,
    attempts: Number(row.attempts),
    error: row.error ?? null,
    created_at: createdAt,
    started_at: startedAt,
    finished_at: finishedAt,
    final_decision: row.final_decision ?? null,
    final_payable_amount: toNum(row.final_payable_amount),
    final_turnaround_seconds: toNum(row.final_turnaround_seconds),
    page_count: Number(row.page_count ?? 0),
    network: row.network ?? null,
    patient_name: row.patient_name ?? null,
    hospital_name: row.hospital_name ?? null,
    admission_date: row.admission_date ?? null,
    total_billed: toNum(row.total_billed),
    payable_amount: toNum(row.payable_amount),
    decision: row.decision ?? null,
    claim_type: row.claim_type ?? null,
    fraud_flags: Array.isArray(row.fraud_flags) ? row.fraud_flags : [],
    saved_steps: Array.isArray(row.saved_steps) ? row.saved_steps : [],
    review_status: row.review_status,
    queue_seconds:
      startedMs != null
        ? (startedMs - createdMs) / 1000
        : (nowMs - createdMs) / 1000,
    processing_seconds:
      startedMs != null && finishedMs != null
        ? (finishedMs - startedMs) / 1000
        : startedMs != null
          ? (nowMs - startedMs) / 1000
          : null,
    turnaround_seconds:
      row.status === "ready" && finishedMs != null
        ? (finishedMs - createdMs) / 1000
        : null,
  };
}

export function normalizePagination(query = {}) {
  const rawPage = Number(query.page);
  const page =
    query.page !== undefined && query.page !== "" && Number.isFinite(rawPage)
      ? Math.max(1, Math.trunc(rawPage))
      : 1;
  const rawSize = Number(query.page_size);
  const pageSize =
    query.page_size !== undefined &&
    query.page_size !== "" &&
    Number.isFinite(rawSize)
      ? Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(rawSize)))
      : DEFAULT_PAGE_SIZE;
  return { page, pageSize, offset: (page - 1) * pageSize };
}

export function normalizeSort(query = {}) {
  const raw = String(query.sort || "created_at");
  const sort = Object.hasOwn(SORT_COLUMNS, raw) ? raw : "created_at";
  const order = query.order === "asc" ? "ASC" : "DESC";
  return { sort, column: SORT_COLUMNS[sort], order };
}

export function buildWhereClause(query = {}) {
  const clauses = [];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    clauses.push(sql.replaceAll("?", `$${params.length}`));
  };

  for (const key of [
    "status",
    "decision",
    "final_decision",
    "claim_type",
    "review_status",
    "owner",
  ]) {
    if (query[key]) add(`${key} = ?`, String(query[key]));
  }
  if (query.network === "true" || query.network === "false") {
    add("network = ?", query.network === "true");
  }
  if (query.flagged === "true") {
    clauses.push("jsonb_array_length(fraud_flags) > 0");
  }
  if (query.flagged === "false") {
    clauses.push("jsonb_array_length(fraud_flags) = 0");
  }
  if (query.fraud_flag) {
    params.push(String(query.fraud_flag));
    clauses.push(`jsonb_exists(fraud_flags, $${params.length})`);
  }
  if (query.unassigned === "true") {
    clauses.push("owner IS NULL");
  }
  if (query.unassigned === "false") {
    clauses.push("owner IS NOT NULL");
  }
  if (query.q && String(query.q).trim()) {
    const needle = String(query.q).trim().toLowerCase();
    params.push(needle);
    const idx = `$${params.length}`;
    clauses.push(
      `(strpos(lower(claim_id), ${idx}) > 0 OR strpos(lower(policy_number), ${idx}) > 0 OR strpos(lower(coalesce(patient_name, '')), ${idx}) > 0 OR strpos(lower(coalesce(hospital_name, '')), ${idx}) > 0)`,
    );
  }

  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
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

function filterLocalSummaries(summaries, query = {}) {
  let list = summaries;
  for (const key of [
    "status",
    "decision",
    "final_decision",
    "claim_type",
    "review_status",
    "owner",
  ]) {
    if (query[key]) list = list.filter((item) => item[key] === query[key]);
  }
  if (query.network === "true" || query.network === "false") {
    const target = query.network === "true";
    list = list.filter((item) => item.network === target);
  }
  if (query.flagged === "true") {
    list = list.filter((item) => item.fraud_flags.length > 0);
  }
  if (query.flagged === "false") {
    list = list.filter((item) => item.fraud_flags.length === 0);
  }
  if (query.fraud_flag) {
    list = list.filter((item) => item.fraud_flags.includes(query.fraud_flag));
  }
  if (query.unassigned === "true") {
    list = list.filter((item) => item.owner == null);
  }
  if (query.unassigned === "false") {
    list = list.filter((item) => item.owner != null);
  }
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

export async function openStore(env = process.env, options = {}) {
  const dir = env.CLAIM_DIR || ".claims";
  const hasCloudSql = Boolean(
    env.SQL_HOST && env.SQL_USER && env.SQL_PASSWORD && env.SQL_DB_NAME,
  );
  const databaseUrl =
    typeof env.DATABASE_URL === "string" ? env.DATABASE_URL.trim() : "";

  const pool =
    options.pool ??
    (hasCloudSql
      ? new pg.Pool({
          host: env.SQL_HOST,
          user: env.SQL_USER,
          password: env.SQL_PASSWORD,
          database: env.SQL_DB_NAME,
          max: 10,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 15000,
          query_timeout: 30000,
          statement_timeout: 30000,
          ssl: false,
        })
      : databaseUrl
        ? new pg.Pool({
            connectionString: databaseUrl,
            max: 4,
            connectionTimeoutMillis: 15000,
            query_timeout: 30000,
            statement_timeout: 30000,
            allowExitOnIdle: true,
          })
        : null);

  if (pool && typeof pool.on === "function") {
    pool.on("error", (err) => {
      console.error(
        "Unexpected error on idle SQL pool client:",
        err?.code || err?.message || "unknown",
      );
    });
  }

  const retryOpts = {
    maxRetries: options.maxRetries ?? 3,
    baseDelayMs: options.baseDelayMs ?? 150,
    sleep: options.sleep ?? defaultSleep,
  };

  const cacheLimit = Math.max(
    1,
    Number(options.cacheLimit ?? env.PACKET_CACHE_SIZE) || DEFAULT_CACHE_LIMIT,
  );
  const packetCache = new Map();
  function cacheGet(id) {
    if (!packetCache.has(id)) return undefined;
    const val = packetCache.get(id);
    packetCache.delete(id);
    packetCache.set(id, val);
    return val;
  }
  function cacheSet(id, claim) {
    if (packetCache.has(id)) packetCache.delete(id);
    packetCache.set(id, claim);
    while (packetCache.size > cacheLimit) {
      const oldest = packetCache.keys().next().value;
      packetCache.delete(oldest);
    }
  }
  function cacheDelete(id) {
    packetCache.delete(id);
  }

  const claims = new Map();
  if (!pool) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const file of await fs.readdir(dir)) {
      if (file.endsWith(".bin")) {
        const c = deserialize(await fs.readFile(path.join(dir, file)));
        claims.set(c.claim_id, c);
      }
    }
  }

  const readQuery = (sql, params) =>
    withRetry(() => pool.query(sql, params), retryOpts);

  let loaded = !pool;
  let loading = null;
  let nextBackfillRetryAt = 0;

  async function backfillMissing({
    batchSize = options.backfillBatchSize ?? DEFAULT_BACKFILL_BATCH,
  } = {}) {
    if (!pool) return { inserted: 0, skipped: 0, batches: 0, failed: 0 };
    const size = Math.max(1, Math.min(50, Math.trunc(Number(batchSize) || 5)));
    let cursor = "";
    let inserted = 0;
    let skipped = 0;
    let batches = 0;
    let failed = 0;

    while (true) {
      const { rows } = await readQuery(
        `SELECT p.id
         FROM starr_packets p
         LEFT JOIN starr_summaries s ON s.claim_id = p.id
         WHERE s.claim_id IS NULL AND p.id > $1
         ORDER BY p.id ASC
         LIMIT $2`,
        [cursor, size],
      );
      if (!rows.length) break;
      batches += 1;

      for (const { id } of rows) {
        cursor = id;
        try {
          const pktRes = await readQuery(
            "SELECT packet FROM starr_packets WHERE id = $1",
            [id],
          );
          const bytes = pktRes.rows[0]?.packet;
          if (!bytes) {
            skipped += 1;
            continue;
          }
          const claim = deserialize(bytes);
          const summary = buildSummary(claim);
          const ins = await withRetry(
            () => pool.query(INSERT_MISSING_SUMMARY_SQL, summaryValues(summary)),
            retryOpts,
          );
          if (ins.rowCount > 0) inserted += 1;
          else skipped += 1;
        } catch (err) {
          failed += 1;
          console.error(
            `Summary backfill skipped claim ${id}:`,
            err?.code || err?.message || "unknown",
          );
        }
      }
    }

    if (batches > 0) {
      console.log(
        `Summary backfill finished: inserted=${inserted} skipped=${skipped} failed=${failed} batches=${batches}`,
      );
    }
    return { inserted, skipped, batches, failed };
  }

  async function ensureLoaded(onLoaded) {
    if (loaded) return;
    if (Date.now() < nextBackfillRetryAt) return;
    if (!loading) {
      loading = (async () => {
        try {
          if (!hasCloudSql && databaseUrl && !options.skipBootstrapDdl) {
            await pool.query(
              "CREATE TABLE IF NOT EXISTS starr_packets(id text PRIMARY KEY, packet bytea NOT NULL)",
            );
            await pool.query(CREATE_SUMMARIES_SQL);
          }
          const result = await backfillMissing();
          if (result.failed === 0) {
            loaded = true;
            nextBackfillRetryAt = 0;
          } else {
            nextBackfillRetryAt = Date.now() + 30000;
          }
          if (onLoaded) await onLoaded();
        } catch (error) {
          console.error(
            "Failed to initialize PostgreSQL claim store:",
            error?.code || error?.message || "unknown",
          );
          throw error instanceof Error &&
            error.message === "Database query failed. Please try again later."
            ? error
            : new Error("Database query failed. Please try again later.", {
                cause: error,
              });
        } finally {
          loading = null;
        }
      })();
    }
    return loading;
  }

  let tail = Promise.resolve();
  function save(c) {
    const bytes = serialize(c);
    const id = c.claim_id;
    const summary = buildSummary(c);
    const task = tail.then(async () => {
      if (pool) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "INSERT INTO starr_packets(id, packet) VALUES($1, $2) ON CONFLICT(id) DO UPDATE SET packet = excluded.packet",
            [id, bytes],
          );
          await client.query(UPSERT_SUMMARY_SQL, summaryValues(summary));
          await client.query("COMMIT");
          cacheSet(id, c);
          return;
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // Best-effort rollback before releasing client.
          }
          console.error(
            "Failed to persist claim atomically to PostgreSQL:",
            error?.code || error?.message || "unknown",
          );
          throw new Error("Database query failed. Please try again later.", {
            cause: error,
          });
        } finally {
          client.release();
        }
      }
      const file = path.join(dir, id + ".bin");
      await fs.writeFile(file + ".tmp", bytes, { mode: 0o600 });
      await fs.rename(file + ".tmp", file);
      claims.set(id, c);
    });
    tail = task.catch(() => {});
    return task;
  }

  async function getSummary(id) {
    if (!pool) {
      const c = claims.get(id);
      return c ? buildSummary(c) : null;
    }
    const { rows } = await readQuery(
      "SELECT * FROM starr_summaries WHERE claim_id = $1",
      [id],
    );
    return rows[0] ?? null;
  }

  async function getClaim(id) {
    if (!pool) return claims.get(id) ?? null;
    const cached = cacheGet(id);
    if (cached !== undefined) return cached;
    const { rows } = await readQuery(
      "SELECT packet FROM starr_packets WHERE id = $1",
      [id],
    );
    if (!rows[0]?.packet) return null;
    const claim = deserialize(rows[0].packet);
    cacheSet(id, claim);
    return claim;
  }

  async function listClaims(query = {}) {
    const { page, pageSize, offset } = normalizePagination(query);
    const { sort, column, order } = normalizeSort(query);

    if (!pool) {
      const nowMs = Date.now();
      const all = Array.from(claims.values()).map((c) =>
        formatSummaryRow(buildSummary(c), nowMs),
      );
      const items = filterLocalSummaries(all, query);
      const dirSign = order === "ASC" ? 1 : -1;
      items.sort((a, b) => {
        const va = a[sort];
        const vb = b[sort];
        if (va == null && vb == null)
          return a.claim_id.localeCompare(b.claim_id);
        if (va == null) return 1;
        if (vb == null) return -1;
        if (typeof va === "number" && typeof vb === "number")
          return (va - vb) * dirSign || a.claim_id.localeCompare(b.claim_id);
        return (
          String(va).localeCompare(String(vb)) * dirSign ||
          a.claim_id.localeCompare(b.claim_id)
        );
      });
      return {
        total: items.length,
        page,
        page_size: pageSize,
        items: items.slice(offset, offset + pageSize),
      };
    }

    const { whereSql, params } = buildWhereClause(query);
    const countRes = await readQuery(
      `SELECT count(*)::int AS total FROM starr_summaries ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const listParams = [...params, pageSize, offset];
    const limitIdx = `$${params.length + 1}`;
    const offsetIdx = `$${params.length + 2}`;
    const rowsRes = await readQuery(
      `SELECT claim_id, revision, policy_number, owner, status, attempts, error,
              created_at, started_at, finished_at, final_decision, final_payable_amount,
              final_turnaround_seconds, page_count, network, patient_name, hospital_name,
              admission_date, total_billed, payable_amount, decision, claim_type,
              fraud_flags, saved_steps, review_status, queue_seconds, processing_seconds,
              turnaround_seconds
       FROM starr_summaries
       ${whereSql}
       ORDER BY ${column} ${order} NULLS LAST, claim_id ASC
       LIMIT ${limitIdx} OFFSET ${offsetIdx}`,
      listParams,
    );
    const nowMs = Date.now();
    return {
      total,
      page,
      page_size: pageSize,
      items: rowsRes.rows.map((row) => formatSummaryRow(row, nowMs)),
    };
  }

  async function getMetrics(query = {}) {
    if (!pool) {
      const nowMs = Date.now();
      const all = Array.from(claims.values()).map((c) =>
        formatSummaryRow(buildSummary(c), nowMs),
      );
      const list = filterLocalSummaries(all, query);
      const count = (fn) => list.filter(fn).length;
      const finalized = list.filter((i) => i.final_decision != null);
      const overridden = count((i) => i.review_status === "overridden");
      const timedReady = list.filter((i) => i.turnaround_seconds != null);
      const queued = list.filter((i) => i.status === "queued");
      return {
        total: list.length,
        queued: queued.length,
        processing: count((i) => i.status === "processing"),
        ready: count((i) => i.status === "ready"),
        failed: count((i) => i.status === "failed"),
        needs_review: count((i) => i.review_status === "needs_review"),
        awaiting_approval: count(
          (i) => i.review_status === "awaiting_approval",
        ),
        flagged: count((i) => i.fraud_flags.length > 0),
        approved: count((i) => i.review_status === "approved"),
        overridden,
        evidence_requested: count(
          (i) => i.review_status === "evidence_requested",
        ),
        override_rate: finalized.length ? overridden / finalized.length : null,
        mean_final_turnaround_seconds: mean(
          list.map((i) => i.final_turnaround_seconds).filter((v) => v != null),
        ),
        timed_ready: timedReady.length,
        mean_queue_seconds: mean(timedReady.map((i) => i.queue_seconds)),
        mean_processing_seconds: mean(
          timedReady.map((i) => i.processing_seconds).filter((v) => v != null),
        ),
        mean_turnaround_seconds: mean(
          timedReady.map((i) => i.turnaround_seconds),
        ),
        median_turnaround_seconds: percentile(
          timedReady.map((i) => i.turnaround_seconds),
          0.5,
        ),
        p95_turnaround_seconds: percentile(
          timedReady.map((i) => i.turnaround_seconds),
          0.95,
        ),
        oldest_queued_seconds: queued.length
          ? Math.max(
              ...queued.map(
                (i) => (nowMs - new Date(i.created_at).getTime()) / 1000,
              ),
            )
          : null,
      };
    }

    const { whereSql, params } = buildWhereClause(query);
    const nowIso = new Date().toISOString();
    const nowIdx = `$${params.length + 1}`;
    const res = await readQuery(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE status = 'queued')::int AS queued,
         count(*) FILTER (WHERE status = 'processing')::int AS processing,
         count(*) FILTER (WHERE status = 'ready')::int AS ready,
         count(*) FILTER (WHERE status = 'failed')::int AS failed,
         count(*) FILTER (WHERE review_status = 'needs_review')::int AS needs_review,
         count(*) FILTER (WHERE review_status = 'awaiting_approval')::int AS awaiting_approval,
         count(*) FILTER (WHERE jsonb_array_length(fraud_flags) > 0)::int AS flagged,
         count(*) FILTER (WHERE review_status = 'approved')::int AS approved,
         count(*) FILTER (WHERE review_status = 'overridden')::int AS overridden,
         count(*) FILTER (WHERE review_status = 'evidence_requested')::int AS evidence_requested,
         count(*) FILTER (WHERE final_decision IS NOT NULL)::int AS finalized,
         avg(final_turnaround_seconds) FILTER (WHERE final_turnaround_seconds IS NOT NULL) AS mean_final_turnaround_seconds,
         count(*) FILTER (WHERE turnaround_seconds IS NOT NULL)::int AS timed_ready,
         avg(coalesce(queue_seconds, EXTRACT(EPOCH FROM (${nowIdx}::timestamptz - created_at)))) FILTER (WHERE turnaround_seconds IS NOT NULL) AS mean_queue_seconds,
         avg(processing_seconds) FILTER (WHERE turnaround_seconds IS NOT NULL AND processing_seconds IS NOT NULL) AS mean_processing_seconds,
         avg(turnaround_seconds) FILTER (WHERE turnaround_seconds IS NOT NULL) AS mean_turnaround_seconds,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY turnaround_seconds) FILTER (WHERE turnaround_seconds IS NOT NULL) AS median_turnaround_seconds,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY turnaround_seconds) FILTER (WHERE turnaround_seconds IS NOT NULL) AS p95_turnaround_seconds,
         max(EXTRACT(EPOCH FROM (${nowIdx}::timestamptz - created_at))) FILTER (WHERE status = 'queued') AS oldest_queued_seconds
       FROM starr_summaries
       ${whereSql}`,
      [...params, nowIso],
    );
    const row = res.rows[0] ?? {};
    const finalized = Number(row.finalized ?? 0);
    const overridden = Number(row.overridden ?? 0);
    return {
      total: Number(row.total ?? 0),
      queued: Number(row.queued ?? 0),
      processing: Number(row.processing ?? 0),
      ready: Number(row.ready ?? 0),
      failed: Number(row.failed ?? 0),
      needs_review: Number(row.needs_review ?? 0),
      awaiting_approval: Number(row.awaiting_approval ?? 0),
      flagged: Number(row.flagged ?? 0),
      approved: Number(row.approved ?? 0),
      overridden,
      evidence_requested: Number(row.evidence_requested ?? 0),
      override_rate: finalized ? overridden / finalized : null,
      mean_final_turnaround_seconds: toNum(row.mean_final_turnaround_seconds),
      timed_ready: Number(row.timed_ready ?? 0),
      mean_queue_seconds: toNum(row.mean_queue_seconds),
      mean_processing_seconds: toNum(row.mean_processing_seconds),
      mean_turnaround_seconds: toNum(row.mean_turnaround_seconds),
      median_turnaround_seconds: toNum(row.median_turnaround_seconds),
      p95_turnaround_seconds: toNum(row.p95_turnaround_seconds),
      oldest_queued_seconds: toNum(row.oldest_queued_seconds),
    };
  }

  async function getOfficerMetrics() {
    if (!pool) {
      const byActor = new Map();
      for (const c of claims.values()) {
        for (const e of c.events ?? []) {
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
      return Array.from(byActor.values())
        .map(({ claimSet, ...rest }) => ({
          ...rest,
          claims: claimSet.size,
          active_seconds: rest.timed ? rest.active_seconds : null,
        }))
        .sort(
          (a, b) =>
            b.actions - a.actions ||
            String(a.actor_id).localeCompare(String(b.actor_id)),
        );
    }

    const { rows } = await readQuery(
      `SELECT
         e->>'actor_id' AS actor_id,
         count(*)::int AS actions,
         count(DISTINCT s.claim_id)::int AS claims,
         count(*) FILTER (WHERE e->>'event_type' = 'approve')::int AS accepted,
         count(*) FILTER (WHERE e->>'event_type' = 'override')::int AS overrides,
         count(*) FILTER (WHERE e->>'event_type' = 'correct')::int AS corrections,
         count(*) FILTER (WHERE e->>'event_type' = 'request_evidence')::int AS requests,
         count(*) FILTER (WHERE e->>'active_seconds' IS NOT NULL)::int AS timed,
         sum((e->>'active_seconds')::double precision) FILTER (WHERE e->>'active_seconds' IS NOT NULL) AS active_seconds
       FROM starr_summaries s,
            jsonb_array_elements(s.officer_events) AS e
       GROUP BY e->>'actor_id'
       ORDER BY actions DESC, actor_id ASC NULLS LAST`,
    );
    return rows.map((row) => ({
      actor_id: row.actor_id ?? null,
      actions: Number(row.actions ?? 0),
      claims: Number(row.claims ?? 0),
      accepted: Number(row.accepted ?? 0),
      overrides: Number(row.overrides ?? 0),
      corrections: Number(row.corrections ?? 0),
      requests: Number(row.requests ?? 0),
      timed: Number(row.timed ?? 0),
      active_seconds:
        Number(row.timed ?? 0) > 0 ? toNum(row.active_seconds) : null,
    }));
  }

  async function getBillKeys() {
    if (!pool) return Array.from(claims.values());
    const { rows } = await readQuery(
      "SELECT claim_id, bill_keys FROM starr_summaries WHERE jsonb_array_length(bill_keys) > 0",
    );
    return rows;
  }

  async function getPendingJobs() {
    if (!pool) {
      return Array.from(claims.values())
        .filter(
          (c) =>
            ["processing", "queued"].includes(c.status) ||
            ["processing", "queued"].includes(c.submission?.state),
        )
        .map((c) => ({
          claim_id: c.claim_id,
          status: c.status,
          submission_state: c.submission?.state ?? null,
          submission_send_requested: Boolean(c.submission?.sendRequested),
        }));
    }
    const { rows } = await readQuery(
      `SELECT claim_id, status, submission_state, submission_send_requested
       FROM starr_summaries
       WHERE status IN ('queued', 'processing')
          OR submission_state IN ('queued', 'processing')`,
    );
    return rows.map((row) => ({
      claim_id: row.claim_id,
      status: row.status,
      submission_state: row.submission_state ?? null,
      submission_send_requested: Boolean(row.submission_send_requested),
    }));
  }

  return {
    claims,
    save,
    ensureLoaded,
    backfillMissing,
    getSummary,
    getClaim,
    listClaims,
    getMetrics,
    getOfficerMetrics,
    getBillKeys,
    getPendingJobs,
    cacheDelete,
    cacheSize: () => packetCache.size,
    summarizeClaim: (c) => formatSummaryRow(buildSummary(c)),
    kind: pool ? "postgres" : "local",
    close: () => (pool && typeof pool.end === "function" ? pool.end() : undefined),
  };
}
