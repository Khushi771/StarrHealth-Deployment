# StarrHealth | Claims review copilot

[Open the officer workbench](https://starrhealth-deployment.ai.studio/) · [Check service health](https://starrhealth-deployment.ai.studio/health) · [Inspect CLM001 JSON](https://starrhealth-deployment.ai.studio/api/eval/claims/CLM001) · [Changelog](CHANGELOG.md)

Starr Health handles 40,000 claims per month. Officers read 10–40 pages per claim and turnaround averages four days. This hackathon prototype brings source documents, payment calculations, fraud alerts and officer review into one screen.

**Synthetic data only.** The public workbench has no sign-in. Anyone with access can see uploaded documents and use demo actions. Use only the supplied synthetic pack or invented records. The sandbox does not pay real claims.

## Quick start for judges

| Goal | Where to start |
|---|---|
| Review a payment | [Open CLM001](https://starrhealth-deployment.ai.studio/#claim/CLM001) and compare each deduction with its source page |
| Inspect fraud detection | [View a duplicate result](https://starrhealth-deployment.ai.studio/api/eval/claims/PUBLIC-27DEC-83T) with `duplicate_bill` |
| Verify SOAP delivery | [Open the sandbox test claim](https://starrhealth-deployment.ai.studio/#claim/E2E-27DEC-9K42) and select **Audit trail** |
| Run the automated hook | [Submit and poll a synthetic claim](#public-evaluation-api) |
| Review the change request | [Compare six M7 cases](#m7--admission-date-rollout) |
| Reproduce the build | [Run locally](#run-locally) |

## Three-minute walkthrough

1. Search for **CLM001**. Compare ₹51,950 billed with ₹51,300 payable. Inspect deductions and the policy clause references in Adjudication. Open a source link in Extracted fields to check a value against the scan.
2. Open **CLM032** to see a duplicate-bill alert. A query sends the case to a person. Its payable amount is provisional.
3. Open **E2E-27DEC-9K42** and inspect the audit trail. This intentional duplicate of CLM002 demonstrates an officer override, sandbox submission and a second status check. Both checks returned ₹29,900 with one SOAP write.
4. For a new synthetic claim, use **Upload claim**, enter its policy and network status, then choose **Assign to me**. Review the evidence before locking a decision. Submitting to the sandbox is a separate action. Use **Operations** to inspect review and turnaround metrics.

## Public evaluation API

**Base URL** `https://starrhealth-deployment.ai.studio`

| Method | Path | Expected response |
|---|---|---|
| GET | `/health` | HTTP 200 with service and storage status |
| POST | `/api/eval/claims` | HTTP 202 with `status_url` |
| GET | The returned `status_url` | HTTP 200 with `status` and `result` |

To check an existing result without creating a claim, run

```bash
curl -fsS https://starrhealth-deployment.ai.studio/api/eval/claims/CLM001
```

The published service enables `ENABLE_EVAL=true`. POST JSON to `/api/eval/claims` with a unique claim ID, policy number, public file URLs and a Boolean network value. Each successful new submission adds a persistent demo record. Use direct, publicly reachable PDF, JPEG or PNG URLs.

The following Bash example requires curl and jq. It deliberately reuses five pages already in the queue, so expect a duplicate flag. To test a fresh case, replace the URLs and policy together.

```bash
base=https://starrhealth-deployment.ai.studio
id="CHECK-$(date +%s)"
payload=$(jq -n --arg id "$id" --arg base "$base" '{
  claim_id: $id, policy_number: "STH2400074", network: true,
  files: [range(1;6) | $base + "/api/claims/CLM001/pages/" + tostring]
}')
path=$(curl -fsS -H 'Content-Type: application/json' -d "$payload" \
  "$base/api/eval/claims" | jq -er .status_url) || exit 1
for attempt in {1..60}; do
  result=$(curl -fsS "$base$path") || exit 1
  echo "$result"
  case $(jq -r .status <<< "$result") in
    ready) break ;;
    failed) exit 1 ;;
  esac
  sleep 3
done
jq -e '.status == "ready"' <<< "$result" >/dev/null
```

HTTP 202 returns a relative `status_url`. Poll it for `queued`, `processing`, `ready` or `failed`. The result is null while pending. An identical replay returns the same URL. A changed payload under an existing ID returns 409. Invalid network types return 422 and unknown IDs return 404.

### Interpreting results

A status of `ready` means processing finished. The decision can still be `query` if evidence needs review. A query amount is provisional. The evaluation endpoint does not submit a decision to the SOAP sandbox.

| Decision | Meaning |
|---|---|
| `approve` | Pay the full bill |
| `partial` | Pay less than the billed total |
| `reject` | No amount is payable |
| `query` | An officer must resolve a question before payment |

The original CLM001 and its duplicate have the same calculated amount. The original returns `partial` as shown below. The duplicate returns `query` because the bill already exists.

#### Original CLM001 response

```json
{
  "status": "ready",
  "result": {
    "decision": "partial",
    "payable_amount": 51300,
    "claim_type": "inpatient",
    "fields": {
      "patient_name": "Geeta Menon",
      "admission_date": "2026-11-21",
      "discharge_date": "2026-11-27",
      "diagnosis": "Dengue fever",
      "total_billed": 51950
    },
    "fraud_flags": []
  }
}
```

## Run locally

Use Node.js 22.13+ and npm with native optional dependencies enabled. Run from the repository root.

```bash
git clone https://github.com/Khushi771/StarrHealth-Deployment.git
cd StarrHealth-Deployment
npm ci
npm test
npm run lint
npm run build
cp .env.example .env
# Fill in server credentials before processing uploads.
node --env-file=.env server.mjs
```

Open http://localhost:3000. A new local instance starts empty. The isolated Node tests use fixtures and mocked external calls. They need no cloud credentials. Use `npm start` when the environment is already exported. For a single-container installation with a persistent local volume, run `docker compose up --build` with the same .env file.

| Setting | Purpose |
|---|---|
| GEMINI_API_KEY or GEMINI_KEY | Server-only OCR key. GEMINI_KEY takes precedence. |
| GEMINI_MODEL, GEMINI_TIMEOUT_SECONDS | Default model gemini-3.1-flash-lite, 90 seconds per call. |
| SOAP_USERNAME, SOAP_PASSWORD | Credentials from the challenge brief for the hosted sandbox. |
| ENABLE_EVAL | Set to true or 1 to register evaluation routes. |
| DATABASE_URL | Optional PostgreSQL connection for a fresh installation. The role needs table creation rights on first use. |
| SQL_HOST, SQL_USER, SQL_PASSWORD, SQL_DB_NAME | Existing managed Cloud SQL installation with provisioned starr_packets and starr_summaries. All four together take precedence over DATABASE_URL. |
| CLAIM_DIR, PORT | Local fallback .claims and HTTP port 3000. |

Firebase setup is unnecessary for this Node.js application. Keep credentials outside Git. Use a dedicated test database. The container still calls external OCR and sandbox services during live processing.

## How a claim moves through the system

```mermaid
flowchart LR
  A[Upload or URL intake] --> B[Express queue]
  B --> C[Page rendering and Gemini extraction]
  C --> D[Cross-document checks]
  P[SOAP policy lookup] --> E[Deterministic adjudication]
  D --> E
  E --> F[Officer workbench]
  F --> G[Locked decision]
  G --> H[SOAP submit and reconcile]
  B --> I[(Claim packets and summaries)]
  F --> I
  H --> I
```

- [Intake](server.mjs) validates requests. [Document processing](runtime/documents.mjs) prepares source pages. [Gemini](runtime/gemini.mjs) extracts structured evidence including Hindi text. Officers should verify uncertain handwriting.
- [Reconciliation](runtime/reconcile.mjs) checks identity, dates, totals and duplicates. [Rules](server-data.mjs) calculate per-line deductions and payment. The Node deployment uses embedded clause references and claim-based chat responses. It does not independently verify citations against uploaded policy PDFs or run a separate LLM policy reviewer.
- [Storage](runtime/store.mjs) keeps full packets and lightweight summaries. PostgreSQL filters and paginates the queue. Documents load on demand. The local fallback uses files. The [worker](runtime/jobs.mjs) runs inside the server process. Use one writer for this prototype.
- [SOAP](runtime/soap.mjs) handles sessions and checks existing decisions before sending. A conflicting prior decision requires investigation. After an uncertain write, reconcile before considering another submission. The [React UI](frontend/src) presents sources, decisions and audit events.

## M7 • Admission-date rollout

Admissions from 1 January 2027 qualify for the new rules. Same-day stays or discharge summaries marked day care skip room caps and proportional deductions. Non-network treatment adds 15 percentage points to the plan co-pay, capped at 30%. The admission date determines eligibility even when processing occurs later. The change does not require rewriting stored decisions.

Run `node --test runtime/m7.test.mjs`. Each pair compares 31 December 2026 and 1 January 2027 admissions with ₹50,000 in doctor fees. The marked overnight case provides ₹10,000 daily room rent as evidence to exercise proration under the old rules.

| Case | Before | After |
|---|---:|---:|
| Family, marked day-care, in network | partial ₹30,000 | approve ₹50,000 |
| Family, overnight, outside network | approve ₹50,000 | partial ₹42,500 |
| Smart age 60, same day, outside network | approve ₹50,000 | partial ₹42,500 |
| Smart age 61, same day, outside network | partial ₹45,000 | partial ₹37,500 |
| Senior, overnight, outside network | partial ₹40,000 | partial ₹35,000 |
| Senior, same day, outside network | partial ₹40,000 | partial ₹35,000 |

## Verification record

| Check | Observed result |
|---|---|
| Clean install, TypeScript checks and production build | Passed |
| Node test suite | 21 passed, including six paired M7 scenarios |
| Docker image smoke test | Homepage, health check and queue API returned HTTP 200 |
| Public evaluation hook | Five JPEG URLs accepted, processing reached `ready`, duplicate flagged |
| SOAP sandbox | One recorded write and two successful status checks for ₹29,900 |
| PostgreSQL migration | All 61 packets present at migration time retained their original checksums |

These checks cover different stages of the submission. The queue changes as people add test claims. The labelled evaluation below uses a fixed sample so that later demo uploads do not affect its scores.

## Evaluation and limitations

The 27 December 2026 preview run used the [challenge pack](https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797832538736-starr_claims_v1.zip), in-network for all 60 cases. All 60 finished after two retries. Seven had flags. The 20 labelled cases yielded the following exact matches. These figures exclude later smoke tests.

| Metric | Matches |
|---|---:|
| Patient name and admission date | 20/20 each |
| Discharge date, diagnosis and billed amount | 19/20 each |
| Decision | 14/20 |
| Payable amount | 14/20 |
| All measured fields, decision and amount together | 6/20 |

CLM001 illustrates a label discrepancy. The gold decision is approve despite a ₹650 reduction. The app follows the brief and returns partial. Investigate amount mismatches separately. These are historical synthetic results. The unit suite does not rerun hosted OCR. Free-tier quotas, timeouts and idle connections can delay processing. A failed claim may require manual retry. Confirm waiting periods, duration exclusions and policy wording with an officer before relying on any recommendation.

## Five-officer pilot and India residency

The demo runs on Google AI Studio Starter Tier with Cloud SQL in Singapore. **It does not meet India-only residency requirements.** Do not use real records here.

1. Before a pilot, map current review time, query causes, fraud escalation and SOAP failure paths with claims, medical, security and operations leads. Obtain signed-off examples for each plan and date boundary.
2. Deploy inside approved Indian infrastructure. Keep document storage, database, backups, model inference, queues, logs and monitoring in India. Block unapproved egress. Replace demo identity with SSO and role checks. Require encryption, retention limits, access reviews and tamper-resistant audit storage.
3. Run five officers in shadow mode for two weeks with no core writes. Compare against independent human reviews. Track median turnaround against four days, p95 processing time, exact payable and decision accuracy, false fraud alerts, overrides and cost per claim.
4. Proposed gates are median turnaround below two days, at least 95% exact payable and decision agreement, and zero duplicate writes. Current gold scores fall short. Expand only after independent validation, capacity testing and sign-off. Pause writes on discrepancies, reconcile pending references and revert to manual review.
