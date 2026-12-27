import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { Readable } from "node:stream";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import sharp from "sharp";

test("evaluation HTTP contract, idempotency and restart", async (t) => {
  process.env.PORT = "0";
  process.env.CLAIM_DIR = await mkdtemp(tmpdir() + "/starr-http-");
  delete process.env.DATABASE_URL;
  delete process.env.SQL_HOST;
  delete process.env.SQL_USER;
  delete process.env.SQL_PASSWORD;
  delete process.env.SQL_DB_NAME;
  delete process.env.K_SERVICE;
  Object.assign(process.env, {
    ENABLE_EVAL: "true",
    SOAP_USERNAME: "test",
    SOAP_PASSWORD: "test",
    GEMINI_KEY: "test",
  });
  const buffer = await sharp({
    create: { width: 15, height: 15, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  t.mock.method(https, "get", (url, opts, cb) => {
    const stream = Readable.from([buffer]);
    stream.statusCode = 200;
    cb(stream);
    return stream;
  });
  const request = globalThis.fetch;
  const packet = {
    pages: [
      {
        page_number: 1,
        document_type: "bill",
        patient_name: "Test",
        admission_date: "2027-01-04",
        discharge_date: "2027-01-04",
        total_billed: 900,
        diagnosis: "dialysis",
        eligibility: [],
      },
    ],
    lines: [
      { page: 1, description: "lab", amount: 900, category: "diagnostics" },
    ],
  };
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const op = headers.SOAPAction;
    if (!op)
      return Response.json({
        candidates: [
          { content: { parts: [{ text: JSON.stringify(packet) }] } },
        ],
      });
    const body =
      op === "Login"
        ? "<SessionToken>X</SessionToken>"
        : "<Policy><PolicyNumber>P</PolicyNumber><Plan>SMART</Plan><Age>36</Age><MemberName>Test</MemberName><SumInsured>500000</SumInsured><DateOfBirth>1991-01-01</DateOfBirth><FirstPolicyStartDate>2020-01-01</FirstPolicyStartDate></Policy>";
    return new Response(
      "<Envelope><Body><" +
        op +
        "Response>" +
        body +
        "</" +
        op +
        "Response></Body></Envelope>",
    );
  });
  async function boot(name) {
    const { server } = await import("../server.mjs?" + name);
    if (!server.listening) await once(server, "listening");
    t.after(() => server.close());
    return { server, url: "http://127.0.0.1:" + server.address().port };
  }
  const { server, url } = await boot("first");
  const path = "/api/eval/claims";
  const post = (network) =>
    request(url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        claim_id: "A",
        policy_number: "P",
        files: ["https://1.1.1.1/a.png"],
        network,
      }),
    });
  const r = await post(false);
  assert.equal(r.status, 202);
  const { status_url } = await r.json();
  assert.equal(status_url, path + "/A");
  assert.equal((await post(false)).status, 202);
  assert.equal((await post(true)).status, 409);
  let status;
  for (let i = 0; i < 50; i++) {
    status = await (await request(url + status_url)).json();
    if (status.status === "ready") break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status.result?.payable_amount, 765);
  assert.equal(status.result.claim_type, "daycare");
  await new Promise((resolve) => server.close(resolve));
  const again = await boot("second");
  assert.deepEqual(
    await (await request(again.url + status_url)).json(),
    status,
  );

  const body = new FormData();
  body.set("claim_id", "B");
  body.set("policy_number", "P");
  body.set("network", "true");
  body.set("files", new Blob([buffer], { type: "image/png" }), "scan.png");
  const upload = await request(again.url + "/api/claims/upload", {
    method: "POST",
    body,
  });
  assert.equal(upload.status, 202);
  for (let i = 0; i < 50; i++) {
    const b = await (await request(again.url + path + "/B")).json();
    if (b.status === "ready") {
      assert.ok(b.result.fraud_flags.includes("duplicate_bill"));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("Multipart upload did not finish");
});
