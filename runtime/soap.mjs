import { XMLParser, XMLValidator, XMLBuilder } from "fast-xml-parser";
import { setTimeout as pause } from "node:timers/promises";

const endpoint = "https://d1zpa9eaxy19y4.cloudfront.net/core";
const parser = new XMLParser({
  removeNSPrefix: true,
  parseTagValue: false,
  processEntities: false,
});
const builder = new XMLBuilder();
const fail = (code) => {
  throw new Error(code);
};
const required = (value) =>
  (typeof value === "string" && value.trim()) || fail("INVALID_RESPONSE");

export class Core {
  constructor(env = process.env, transport = fetch) {
    this.env = env;
    this.transport = transport;
    if (env.SOAP_ENDPOINT_URL && env.SOAP_ENDPOINT_URL !== endpoint)
      fail("SANDBOX_ONLY");
  }

  async call(operation, fields) {
    const xml = builder.build(
      Object.fromEntries(
        Object.entries(fields).map(([k, v]) => ["c:" + k, String(v)]),
      ),
    );
    const body = `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:c="http://starrhealth.example/core/v1"><s:Body><c:${operation}>${xml}</c:${operation}></s:Body></s:Envelope>`;
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.transport(endpoint, {
          method: "POST",
          body,
          redirect: "error",
          headers: {
            SOAPAction: operation,
            "Content-Type": "text/xml; charset=utf-8",
          },
          signal: AbortSignal.timeout(15000),
        });
        if ([429, 502, 503, 504].includes(r.status)) fail("SYSTEM_BUSY");
        const text = await r.text();
        if (
          text.length > 100000 ||
          /<!DOCTYPE/i.test(text) ||
          XMLValidator.validate(text) !== true
        )
          fail("INVALID_RESPONSE");
        const payload = parser.parse(text)?.Envelope?.Body;
        if (payload?.Fault) {
          const fault =
            payload.Fault.detail?.ErrorCode ||
            text.match(/<(?:\w+:)?ErrorCode>([A-Z_]+)</)?.[1];
          fail(/^[A-Z_]{1,48}$/.test(fault) ? fault : "UNKNOWN_FAULT");
        }
        const result = payload?.[operation + "Response"];
        if (!r.ok || !result) fail("INVALID_RESPONSE");
        return result;
      } catch (err) {
        const transient =
          err.message === "SYSTEM_BUSY" ||
          err instanceof TypeError ||
          err.name === "TimeoutError";
        if (!transient) throw err;
        if (i === 2 || operation === "SubmitClaimDecision") fail("UNAVAILABLE");
        await pause(300 * 2 ** i);
      }
    }
  }

  async login() {
    const { SOAP_USERNAME: Username, SOAP_PASSWORD: Password } = this.env;
    if (!Username || !Password) fail("SOAP_NOT_CONFIGURED");
    const result = await this.call("Login", { Username, Password });
    this.token = required(result.SessionToken);
    this.expires =
      Date.now() +
      1000 * (Math.min(300, Number(result.ExpiresInSeconds ?? 300)) - 10);
    this.uses = 0;
  }

  async authenticated(op, args) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.token || this.uses >= 24 || Date.now() >= this.expires) {
        this.refresh ??= this.login().finally(() => {
          this.refresh = null;
        });
        await this.refresh;
      }
      const SessionToken = this.token;
      this.uses++;
      try {
        return await this.call(op, { SessionToken, ...args });
      } catch (err) {
        if (err.message !== "SESSION_EXPIRED" || attempt) throw err;
        if (this.token === SessionToken) this.token = null;
      }
    }
  }

  async policy(PolicyNumber) {
    const { Policy: p } = await this.authenticated("GetPolicy", {
      PolicyNumber,
    });
    if (
      p?.PolicyNumber !== PolicyNumber ||
      !["SMART", "FAMILY", "SENIOR"].includes(p.Plan) ||
      !(Number(p.SumInsured) > 0) ||
      !/^\d+$/.test(p.Age)
    )
      fail("INVALID_POLICY");
    return {
      policy_number: PolicyNumber,
      plan: p.Plan,
      member_name: required(p.MemberName),
      gender: p.Gender,
      age: Number(p.Age),
      date_of_birth: required(p.DateOfBirth),
      sum_insured: Number(p.SumInsured),
      first_policy_start_date: required(p.FirstPolicyStartDate),
      inception_date: p.FirstPolicyStartDate,
    };
  }

  async status(ClaimId) {
    const r = await this.authenticated("GetClaimStatus", { ClaimId });
    const status = required(r.Status).toUpperCase();
    if (status === "PENDING" && !r.ReferenceNumber && !r.PayableAmount)
      return null;
    if (!/^\d+(?:\.\d+)?$/.test(r.PayableAmount)) fail("INVALID_RESPONSE");
    return {
      status,
      reference: required(r.ReferenceNumber),
      amount: Number(r.PayableAmount).toFixed(2),
    };
  }

  async send(c) {
    const r = await this.authenticated("SubmitClaimDecision", {
      ClaimId: c.claim_id,
      Decision: c.result.review.decision.toUpperCase(),
      PayableAmount: Number(c.result.review.payable_amount).toFixed(2),
      Remarks: "Officer-authorized revision " + c.revision,
      RequestId: c.submission.request_id,
    });
    return {
      reference: required(r.ReferenceNumber),
      receipt_status: required(r.Status).toUpperCase(),
    };
  }
}

export function mismatch(job, review, observed) {
  if (!job.sends) return "ALREADY_EXISTS";
  if (job.reference && observed.reference !== job.reference)
    return "REFERENCE_MISMATCH";
  if (Number(observed.amount) !== Number(review.payable_amount))
    return "AMOUNT_MISMATCH";
  const allowed = {
    approve: ["APPROVE", "APPROVED"],
    partial: ["PARTIAL", "PARTIALLY_APPROVED"],
    reject: ["REJECT", "REJECTED"],
  };
  if (
    job.reference &&
    job.receipt_status === "RECORDED" &&
    observed.status === "DECIDED"
  )
    return null;
  if (
    Object.values(allowed).flat().includes(job.receipt_status) &&
    !allowed[review.decision].includes(job.receipt_status)
  )
    return "STATUS_MISMATCH";
  return allowed[review.decision].includes(observed.status) ||
    (job.reference &&
      observed.status === job.receipt_status &&
      ["RECORDED", "SUCCESS", "ACCEPTED", "SUBMITTED"].includes(
        observed.status,
      ))
    ? null
    : "STATUS_MISMATCH";
}
