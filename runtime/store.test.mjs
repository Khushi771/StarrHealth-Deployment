import test from "node:test";
import assert from "node:assert/strict";
import { serialize } from "node:v8";
import {
  openStore,
  buildSummary,
  buildWhereClause,
  normalizePagination,
  normalizeSort,
  withRetry,
} from "./store.mjs";
import { reconcile } from "./reconcile.mjs";

function sampleClaim(id = "CLM100", overrides = {}) {
  return {
    claim_id: id,
    revision: 2,
    policy_number: "POL001",
    owner: "OfficerA",
    status: "ready",
    attempts: 1,
    error: null,
    digest: "digest-" + id,
    created_at: "2026-12-01T10:00:00.000Z",
    started_at: "2026-12-01T10:00:05.000Z",
    finished_at: "2026-12-01T10:00:25.000Z",
    network: true,
    saved_steps: ["extraction", "policy"],
    sources: [{ digest: "src-1" }],
    pageAssets: new Map([[1, { mime: "image/png", buffer: Buffer.from("abc") }]]),
    events: [
      {
        event_id: 1,
        actor_type: "system",
        actor_id: "intake",
        event_type: "claim_uploaded",
      },
      {
        event_id: 2,
        actor_type: "officer",
        actor_id: "OfficerA",
        event_type: "approve",
        after_state: { active_seconds: 12.5 },
      },
    ],
    submission: { state: "reconciled", sendRequested: true },
    result: {
      extraction: {
        patient_name: "Demo Patient",
        hospital_name: "Old Lab",
        admission_date: "2026-11-20",
        total_billed: 1200,
        pages: [
          {
            page_number: 1,
            document_type: "bill",
            hospital_name: "City Hospital",
          },
          {
            page_number: 2,
            document_type: "other",
            hospital_name: "Outside Lab",
          },
        ],
      },
      adjudication: {
        decision: "approve",
        payable_amount: 1000,
        claim_type: "inpatient",
        network: true,
      },
      fraud_flags: [],
      billKeys: [{ digest: "src-1", identity: "id-1", page: 1 }],
      reconciliation: {
        requires_review: false,
        fields: {
          hospital_name: {
            value: "Outside Lab",
            status: "conflict",
            evidence: [
              { source: "bill", page: 1, comparison: "matched" },
              { source: "other", page: 2, comparison: "conflict" },
            ],
          },
        },
      },
      review: {
        action: "approve",
        decision: "approve",
        payable_amount: 1000,
        reviewed_at: "2026-12-01T10:01:00.000Z",
      },
    },
    ...overrides,
  };
}

function createFakePool() {
  const packets = new Map();
  const summaries = new Map();
  const log = [];
  let failSummaryUpsert = false;
  let transientFailures = 0;

  async function exec(sql, params = [], inTx = false) {
    const trimmed = sql.trim().replace(/\s+/g, " ");
    log.push({ sql: trimmed, params, inTx });

    if (transientFailures > 0 && /^SELECT /i.test(trimmed)) {
      transientFailures -= 1;
      const err = new Error("Connection terminated unexpectedly");
      err.code = "ECONNRESET";
      throw err;
    }

    if (
      /^SELECT p\.id FROM starr_packets p LEFT JOIN starr_summaries s/i.test(
        trimmed,
      )
    ) {
      const [cursor, limit] = params;
      const ids = [...packets.keys()]
        .filter((id) => !summaries.has(id) && id > cursor)
        .sort()
        .slice(0, limit);
      return { rows: ids.map((id) => ({ id })), rowCount: ids.length };
    }

    if (/^SELECT packet FROM starr_packets WHERE id = \$1$/i.test(trimmed)) {
      const bytes = packets.get(params[0]);
      return { rows: bytes ? [{ packet: bytes }] : [], rowCount: bytes ? 1 : 0 };
    }

    if (/^SELECT \* FROM starr_summaries WHERE claim_id = \$1$/i.test(trimmed)) {
      const row = summaries.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    if (/^INSERT INTO starr_packets/i.test(trimmed)) {
      packets.set(params[0], params[1]);
      return { rows: [], rowCount: 1 };
    }

    if (/^INSERT INTO starr_summaries/i.test(trimmed)) {
      if (failSummaryUpsert) {
        throw new Error("Simulated summary failure");
      }
      const claimId = params[0];
      const isDoNothing = /DO NOTHING/i.test(trimmed);
      if (isDoNothing && summaries.has(claimId)) {
        return { rows: [], rowCount: 0 };
      }
      summaries.set(claimId, {
        claim_id: claimId,
        revision: params[1],
        policy_number: params[2],
        owner: params[3],
        status: params[4],
        submission_state: params[5],
        submission_send_requested: params[6],
        attempts: params[7],
        error: params[8],
        digest: params[9],
        created_at: params[10],
        started_at: params[11],
        finished_at: params[12],
        reviewed_at: params[13],
        final_decision: params[14],
        final_payable_amount: params[15],
        final_turnaround_seconds: params[16],
        page_count: params[17],
        network: params[18],
        patient_name: params[19],
        hospital_name: params[20],
        admission_date: params[21],
        total_billed: params[22],
        payable_amount: params[23],
        decision: params[24],
        claim_type: params[25],
        fraud_flags: JSON.parse(params[26]),
        saved_steps: JSON.parse(params[27]),
        review_status: params[28],
        queue_seconds: params[29],
        processing_seconds: params[30],
        turnaround_seconds: params[31],
        bill_keys: JSON.parse(params[32]),
        officer_events: JSON.parse(params[33]),
        updated_at: params[34],
      });
      return { rows: [], rowCount: 1 };
    }

    if (/^SELECT claim_id, bill_keys FROM starr_summaries/i.test(trimmed)) {
      const rows = [...summaries.values()]
        .filter((s) => s.bill_keys.length > 0)
        .map((s) => ({ claim_id: s.claim_id, bill_keys: s.bill_keys }));
      return { rows, rowCount: rows.length };
    }

    if (/^SELECT count\(\*\)::int AS total FROM starr_summaries/i.test(trimmed)) {
      return { rows: [{ total: summaries.size }], rowCount: 1 };
    }

    if (/^SELECT claim_id, revision, policy_number/i.test(trimmed)) {
      return { rows: [...summaries.values()].slice(0, 10), rowCount: summaries.size };
    }

    if (/^SELECT claim_id, status, submission_state/i.test(trimmed)) {
      const rows = [...summaries.values()]
        .filter(
          (s) =>
            ["queued", "processing"].includes(s.status) ||
            ["queued", "processing"].includes(s.submission_state),
        )
        .map((s) => ({
          claim_id: s.claim_id,
          status: s.status,
          submission_state: s.submission_state,
          submission_send_requested: s.submission_send_requested,
        }));
      return { rows, rowCount: rows.length };
    }

    throw new Error("Unexpected SQL in fake pool: " + trimmed);
  }

  return {
    packets,
    summaries,
    log,
    setFailSummaryUpsert: (v) => {
      failSummaryUpsert = v;
    },
    setTransientFailures: (n) => {
      transientFailures = n;
    },
    on() {},
    end: async () => {},
    query: (sql, params) => exec(sql, params, false),
    connect: async () => {
      let snapPackets = null;
      let snapSummaries = null;
      return {
        async query(sql, params) {
          if (sql === "BEGIN") {
            snapPackets = new Map(packets);
            snapSummaries = new Map(summaries);
            return { rows: [], rowCount: 0 };
          }
          if (sql === "COMMIT") {
            snapPackets = null;
            snapSummaries = null;
            return { rows: [], rowCount: 0 };
          }
          if (sql === "ROLLBACK") {
            if (snapPackets) {
              packets.clear();
              for (const [k, v] of snapPackets) packets.set(k, v);
            }
            if (snapSummaries) {
              summaries.clear();
              for (const [k, v] of snapSummaries) summaries.set(k, v);
            }
            return { rows: [], rowCount: 0 };
          }
          return exec(sql, params, true);
        },
        release() {},
      };
    },
  };
}

test("buildSummary uses currentResult hospital_name and extracts bill_keys and officer_events", () => {
  const s = buildSummary(sampleClaim("CLM100"));
  assert.equal(s.hospital_name, "City Hospital");
  assert.equal(s.review_status, "approved");
  assert.equal(s.page_count, 1);
  assert.equal(s.queue_seconds, 5);
  assert.equal(s.processing_seconds, 20);
  assert.equal(s.turnaround_seconds, 25);
  assert.equal(s.final_turnaround_seconds, 60);
  assert.deepEqual(s.bill_keys, [
    { digest: "src-1", identity: "id-1", page: 1 },
  ]);
  assert.deepEqual(s.officer_events, [
    { event_type: "approve", actor_id: "OfficerA", active_seconds: 12.5 },
  ]);
  assert.equal(s.submission_state, "reconciled");
  assert.equal(s.submission_send_requested, true);
});

test("postgres store skips startup packet scan, backfills missing-only idempotently, and never overwrites newer rows", async () => {
  const pool = createFakePool();
  const c1 = sampleClaim("CLM001");
  const c2 = sampleClaim("CLM002");
  const c3 = sampleClaim("CLM003");
  pool.packets.set("CLM001", serialize(c1));
  pool.packets.set("CLM002", serialize(c2));
  pool.packets.set("CLM003", serialize(c3));
  // Pre-seed CLM002 with newer revision that must NOT be overwritten
  pool.summaries.set("CLM002", {
    ...buildSummary(c2),
    revision: 99,
    owner: "NewerOfficer",
  });

  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, backfillBatchSize: 1, baseDelayMs: 0, sleep: async () => {} },
  );

  // Zero queries on openStore()
  assert.equal(pool.log.length, 0);
  assert.equal(store.claims.size, 0);
  assert.equal(store.kind, "postgres");

  const first = await store.backfillMissing();
  assert.equal(first.inserted, 2);
  assert.equal(first.batches, 2);
  assert.equal(pool.summaries.get("CLM002").revision, 99);
  assert.equal(pool.summaries.get("CLM002").owner, "NewerOfficer");
  assert.ok(pool.summaries.has("CLM001"));
  assert.ok(pool.summaries.has("CLM003"));

  // Re-run backfill: 0 missing rows, 0 packet reads
  const beforeLen = pool.log.length;
  const second = await store.backfillMissing();
  assert.equal(second.inserted, 0);
  assert.equal(second.batches, 0);
  const newLogs = pool.log.slice(beforeLen);
  assert.equal(
    newLogs.filter((l) => /SELECT packet FROM starr_packets/i.test(l.sql)).length,
    0,
  );
});

test("atomic save commits packet + summary together and rolls back on failure", async () => {
  const pool = createFakePool();
  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, cacheLimit: 2, baseDelayMs: 0, sleep: async () => {} },
  );

  const c1 = sampleClaim("CLM010");
  await store.save(c1);
  assert.ok(pool.packets.has("CLM010"));
  assert.ok(pool.summaries.has("CLM010"));
  assert.equal(store.cacheSize(), 1);

  pool.setFailSummaryUpsert(true);
  const c2 = sampleClaim("CLM011");
  await assert.rejects(() => store.save(c2), /Database query failed/);
  assert.equal(pool.packets.has("CLM011"), false);
  assert.equal(pool.summaries.has("CLM011"), false);
  assert.equal(store.cacheSize(), 1);
});

test("bounded LRU cache evicts least recently used packets", async () => {
  const pool = createFakePool();
  for (const id of ["C1", "C2", "C3"]) {
    pool.packets.set(id, serialize(sampleClaim(id)));
  }
  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, cacheLimit: 2, baseDelayMs: 0, sleep: async () => {} },
  );

  await store.getClaim("C1");
  await store.getClaim("C2");
  assert.equal(store.cacheSize(), 2);
  // Touch C1 so C2 becomes LRU
  await store.getClaim("C1");
  await store.getClaim("C3");
  assert.equal(store.cacheSize(), 2);

  const readsBefore = pool.log.filter((l) =>
    /SELECT packet FROM starr_packets/i.test(l.sql),
  ).length;
  await store.getClaim("C1");
  await store.getClaim("C3");
  const readsAfterCached = pool.log.filter((l) =>
    /SELECT packet FROM starr_packets/i.test(l.sql),
  ).length;
  assert.equal(readsAfterCached, readsBefore);

  await store.getClaim("C2");
  const readsAfterEvicted = pool.log.filter((l) =>
    /SELECT packet FROM starr_packets/i.test(l.sql),
  ).length;
  assert.equal(readsAfterEvicted, readsBefore + 1);
});

test("bounded transient read retries succeed on transient errors and fail fast on schema errors", async () => {
  let calls = 0;
  const out = await withRetry(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error("Connection reset");
        err.code = "ECONNRESET";
        throw err;
      }
      return "ok";
    },
    { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
  );
  assert.equal(out, "ok");
  assert.equal(calls, 3);

  let schemaCalls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          schemaCalls += 1;
          const err = new Error("relation does not exist");
          err.code = "42P01";
          throw err;
        },
        { maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
      ),
    /Database query failed/,
  );
  assert.equal(schemaCalls, 1);

  // Store read retries transparently without falling back to local
  const pool = createFakePool();
  pool.packets.set("C1", serialize(sampleClaim("C1")));
  pool.setTransientFailures(2);
  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, maxRetries: 3, baseDelayMs: 0, sleep: async () => {} },
  );
  const loaded = await store.getClaim("C1");
  assert.equal(loaded.claim_id, "C1");
});

test("parameterized filtering, whitelisted sorting, literal search, and pagination clamping", async () => {
  assert.deepEqual(normalizePagination({}), {
    page: 1,
    pageSize: 10,
    offset: 0,
  });
  assert.deepEqual(normalizePagination({ page: "0", page_size: "500" }), {
    page: 1,
    pageSize: 100,
    offset: 0,
  });
  assert.deepEqual(normalizePagination({ page: "3", page_size: "25" }), {
    page: 3,
    pageSize: 25,
    offset: 50,
  });
  assert.deepEqual(normalizeSort({ sort: "DROP TABLE; --", order: "asc" }), {
    sort: "created_at",
    column: "created_at",
    order: "ASC",
  });
  assert.deepEqual(normalizeSort({ sort: "total_billed", order: "desc" }), {
    sort: "total_billed",
    column: "total_billed",
    order: "DESC",
  });

  const { whereSql, params } = buildWhereClause({
    status: "ready",
    flagged: "true",
    network: "false",
    fraud_flag: "duplicate_bill",
    unassigned: "true",
    q: "100%_test",
  });
  assert.match(whereSql, /status = \$1/);
  assert.match(whereSql, /network = \$2/);
  assert.match(whereSql, /jsonb_array_length\(fraud_flags\) > 0/);
  assert.match(whereSql, /jsonb_exists\(fraud_flags, \$3\)/);
  assert.match(whereSql, /owner IS NULL/);
  assert.match(whereSql, /strpos\(lower\(claim_id\), \$4\) > 0/);
  assert.deepEqual(params, ["ready", false, "duplicate_bill", "100%_test"]);

  const pool = createFakePool();
  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, baseDelayMs: 0, sleep: async () => {} },
  );
  await store.listClaims({
    sort: "evil_col",
    order: "asc",
    page_size: 999,
    page: 2,
  });
  const listLog = pool.log.find((l) =>
    /ORDER BY created_at ASC NULLS LAST, claim_id ASC/i.test(l.sql),
  );
  assert.ok(listLog);
  assert.deepEqual(listLog.params, [100, 100]);
});

test("cross-claim duplicate detection works from lightweight bill_keys rows", async () => {
  const pool = createFakePool();
  const store = await openStore(
    { SQL_HOST: "fake", SQL_USER: "u", SQL_PASSWORD: "p", SQL_DB_NAME: "d" },
    { pool, baseDelayMs: 0, sleep: async () => {} },
  );
  await store.save(sampleClaim("CLM001"));
  const candidates = await store.getBillKeys();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].claim_id, "CLM001");

  const incoming = {
    claim_id: "CLM002",
    policy_number: "POL001",
    network: true,
    sources: [{ digest: "src-1" }],
    revision: 1,
    revisions: new Map(),
    saved_steps: [],
  };
  const pkt = {
    pages: [
      {
        page_number: 1,
        document_type: "bill",
        patient_name: "Demo Patient",
        admission_date: "2026-11-20",
        discharge_date: "2026-11-20",
        total_billed: 1200,
        diagnosis: "Fever",
        eligibility: [],
      },
    ],
    lines: [{ page: 1, amount: 1200, description: "Consult", category: "doctor" }],
  };
  const res = reconcile(incoming, pkt, { plan: "SMART", sum_insured: 500000 }, candidates);
  assert.ok(res.fraud_flags.includes("duplicate_bill"));
  assert.equal(res.duplicate_bills[0].matched_claim_id, "CLM001");
});
