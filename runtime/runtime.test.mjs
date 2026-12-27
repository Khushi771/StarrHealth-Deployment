import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import sharp from "sharp";
import { openStore } from "./store.mjs";
import { jobs } from "./jobs.mjs";
import { prepare, publicTarget } from "./documents.mjs";
import { reconcile, evalStatus } from "./reconcile.mjs";
import { Core, mismatch } from "./soap.mjs";
import { extract } from "./gemini.mjs";
const policy = { plan: "SENIOR", age: 70, sum_insured: 300000 };
function packet(date = "2027-01-01") {
  return {
    pages: [
      {
        page_number: 1,
        document_type: "bill",
        patient_name: "A Rao",
        age: 70,
        admission_date: date,
        discharge_date: date,
        total_billed: 50000,
        diagnosis: "Dialysis",
        eligibility: [],
      },
    ],
    lines: [
      { page: 1, amount: 50000, description: "Doctor fee", category: "doctor" },
    ],
  };
}
const claim = () => ({
  claim_id: "A",
  policy_number: "P",
  network: false,
  sources: [{ digest: "xyz" }],
  revision: 1,
  revisions: new Map(),
  saved_steps: [],
});
test("M7 cutoff, cap, and evaluation fields", () => {
  for (const [date, type, amount] of [
    ["2026-12-31", "inpatient", 40000],
    ["2027-01-01", "daycare", 35000],
  ]) {
    const c = claim();
    c.result = reconcile(c, packet(date), policy, new Map());
    c.status = "ready";
    const { result } = evalStatus(c);
    assert.equal(result.claim_type, type);
    assert.equal(result.payable_amount, amount);
    assert.equal(result.fields.patient_name, "A Rao");
  }
});
test("cross-claim fingerprint, conflicting identity, dates and totals", () => {
  const a = claim();
  a.result = reconcile(a, packet(), policy, new Map());
  const p = packet();
  p.pages.push({
    page_number: 2,
    document_type: "discharge",
    patient_name: "Different",
    discharge_date: "2026-12-31",
  });
  p.lines[0].amount--;
  const b = { ...claim(), claim_id: "B" };
  assert.deepEqual(
    new Set(reconcile(b, p, policy, new Map([["A", a]])).fraud_flags),
    new Set([
      "duplicate_bill",
      "name_age_mismatch",
      "impossible_dates",
      "total_mismatch",
    ]),
  );
});
test("reject private download destinations", async () => {
  await assert.rejects(
    publicTarget("http://localhost", async () => [
      { address: "127.0.0.1", family: 4 },
    ]),
  );
});
test("image to structured Gemini response to durable result", async () => {
  const buffer = await sharp({
    create: { width: 20, height: 20, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  const c = {
    ...claim(),
    ...(await prepare([{ originalname: "bill.png", buffer }])),
  };
  const env = { CLAIM_DIR: await mkdtemp(tmpdir() + "/starr-") };
  const store = await openStore(env);
  const read = (assets) =>
    extract(assets, { GEMINI_KEY: "test" }, async (url, options) => {
      assert.ok(JSON.parse(options.body).contents[0].parts[1].inlineData.data);
      return Response.json({
        candidates: [
          { content: { parts: [{ text: JSON.stringify(packet()) }] } },
        ],
      });
    });
  await jobs({
    ...store,
    core: { policy: async () => policy },
    addEvent() {},
    read,
  }).process(c);
  const saved = (await openStore(env)).claims.get("A");
  assert.equal(saved.status, "ready");
  assert.equal(saved.revisions.get(1).extraction.total_billed, 50000);
  assert.ok(saved.pageAssets.get(1).buffer.length);
});
test("submission reconciles without repeating a write", async () => {
  const c = claim();
  c.result = { review: { decision: "partial", payable_amount: 35000 } };
  c.submission = { sends: 0, attempts: 0, request_id: "unique" };
  let sent = 0;
  const core = new Core(
    { SOAP_USERNAME: "test", SOAP_PASSWORD: "test" },
    async (url, { headers, body }) => {
      const op = headers.SOAPAction;
      if (op === "SubmitClaimDecision") {
        sent++;
        assert.match(body, /unique/);
      }
      const data =
        op === "Login"
          ? "<SessionToken>T</SessionToken>"
          : op === "GetClaimStatus" && !sent
            ? "<Status>PENDING</Status>"
            : "<ReferenceNumber>R</ReferenceNumber><Status>PARTIAL</Status><PayableAmount>35000</PayableAmount>";
      return new Response(
        "<Envelope><Body><" +
          op +
          "Response>" +
          data +
          "</" +
          op +
          "Response></Body></Envelope>",
      );
    },
  );
  const worker = jobs({ core, save() {}, addEvent() {} });
  await worker.submit(c, true);
  await worker.submit(c, false);
  assert.equal(sent, 1);
  assert.equal(c.submission.state, "reconciled");
  assert.equal(
    mismatch(c.submission, c.result.review, { reference: "R", amount: 1 }),
    "AMOUNT_MISMATCH",
  );
});

test("SOAP refreshes an expired session", async () => {
  let logins = 0;
  const core = new Core(
    { SOAP_USERNAME: "test", SOAP_PASSWORD: "test" },
    async (url, { headers }) => {
      const op = headers.SOAPAction;
      if (op === "Login") logins++;
      else if (logins === 1)
        return new Response(
          "<Envelope><Body><Fault><detail><ErrorCode>SESSION_EXPIRED</ErrorCode></detail></Fault></Body></Envelope>",
          { status: 500 },
        );
      const reply =
        op === "Login"
          ? "<SessionToken>token</SessionToken>"
          : "<Status>PENDING</Status>";
      return new Response(
        "<Envelope><Body><" +
          op +
          "Response>" +
          reply +
          "</" +
          op +
          "Response></Body></Envelope>",
      );
    },
  );
  assert.equal(await core.status("A"), null);
  assert.equal(logins, 2);
});
