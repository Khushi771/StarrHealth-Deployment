import { extract } from "./gemini.mjs";
import { reconcile } from "./reconcile.mjs";
import { mismatch } from "./soap.mjs";

export function jobs({
  claims,
  save,
  core,
  addEvent,
  getDuplicateCandidates,
  read = extract,
}) {
  let tail = Promise.resolve();
  function queue(c, work) {
    tail = tail
      .then(() => work(c))
      .catch(() => {
        if (c.submission?.state === "processing") {
          c.submission.state = "failed";
          c.submission.error = "CHECKPOINT_FAILED";
        } else if (c.status === "processing") {
          c.status = "failed";
          c.error = "CHECKPOINT_FAILED";
        }
        console.error("Claim checkpoint unavailable");
      });
    return tail;
  }
  async function processClaim(c) {
    c.status = "processing";
    c.started_at = new Date().toISOString();
    await save(c);
    try {
      if (!c.packet) {
        c.packet = await read(c.pageAssets);
        c.saved_steps = ["extraction"];
        await save(c);
      }
      const policy = await core.policy(c.policy_number);
      const candidates = getDuplicateCandidates
        ? await getDuplicateCandidates()
        : claims;
      c.result = reconcile(c, c.packet, policy, candidates);
      c.revisions.set(c.revision, structuredClone(c.result));
      c.saved_steps.push("policy");
      c.status = "ready";
      delete c.packet;
    } catch (e) {
      c.status = "failed";
      c.error = /^[A-Z_0-9]{1,48}$/.test(e.message)
        ? e.message
        : "PROCESSING_FAILED";
    }
    c.finished_at = new Date().toISOString();
    addEvent(c, {
      event_type: c.error ? "processing_failed" : "adjudication_saved",
      actor_type: "system",
      actor_id: "worker",
      reason: c.error || c.result.adjudication.reason,
      ...(!c.error && c.result?.adjudication
        ? {
            after_state: {
              revision: c.revision,
              rules_version: c.result.adjudication.version,
              claim_type: c.result.adjudication.claim_type,
              decision: c.result.adjudication.decision,
              payable_amount: c.result.adjudication.payable_amount,
            },
          }
        : {}),
    });
    await save(c);
  }
  async function deliver(c, send) {
    const job = c.submission;
    job.state = "processing";
    job.attempts++;
    job.error = null;
    await save(c);
    try {
      let observed = await core.status(c.claim_id);
      if (!observed && send && !job.sends) {
        job.sends++;
        await save(c);
        Object.assign(job, await core.send(c));
        await save(c);
        observed = await core.status(c.claim_id);
      }
      if (!observed) throw Error("NOT_CONFIRMED");
      job.error = mismatch(job, c.result.review, observed);
      job.observed = observed;
      job.state = job.error ? "conflict" : "reconciled";
    } catch (e) {
      job.state = "failed";
      job.error = /^[A-Z_]+$/.test(e.message) ? e.message : "CORE_UNAVAILABLE";
    }
    addEvent(c, {
      event_type: "core_" + job.state,
      actor_type: "system",
      actor_id: "soap",
      reason: job.error || "Core status verified",
      after_state: { ...job },
    });
    await save(c);
  }
  return {
    process: (c) => queue(c, processClaim),
    submit: (c, send = false) => queue(c, () => deliver(c, send)),
  };
}
