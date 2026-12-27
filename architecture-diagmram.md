# Starr Health Architecture Diagram

Overview of the deployed Node.js application (`server.mjs`, `runtime/`, `frontend/`, and PostgreSQL persistence).

## 1. System Overview

```mermaid
flowchart TB
    subgraph Client["Clients"]
        UI["React + Vite Workbench<br/>(frontend/src/)"]
        Eval["Evaluation Caller<br/>(ENABLE_EVAL=true)"]
    end

    subgraph Server["Express 5 Server (server.mjs)"]
        API["REST API & Static Hosting<br/>(Port 3000)"]
        Multer["Upload Stream Guard<br/>(max 40 files, 12 MB)"]
        Rules["Adjudication Engine<br/>(server-data.mjs)"]
        Worker["Serialized Job Worker<br/>(runtime/jobs.mjs)"]
        Docs["Document Pipeline<br/>(runtime/documents.mjs)<br/>pdfjs-dist · @napi-rs/canvas · sharp"]
        Recon["Reconciliation & Dedup<br/>(runtime/reconcile.mjs)"]
        Store["Persistence Layer<br/>(runtime/store.mjs)<br/>Bounded LRU Cache (default 8)<br/>Transient Read Retries (30s timeout)"]
    end

    subgraph External["External Services"]
        Gemini["Gemini REST API<br/>(runtime/gemini.mjs)<br/>generateContent (JSON schema)"]
        SOAP["SOAP Core Sandbox<br/>(runtime/soap.mjs)<br/>Login · GetPolicy · GetClaimStatus · SubmitClaimDecision"]
        FileHost["Public Document URLs<br/>(unicast IP-pinned fetch)"]
    end

    subgraph DB["Storage (Priority Order)"]
        direction TB
        subgraph PG["1. Cloud SQL PostgreSQL (SQL_*) / 2. DATABASE_URL"]
            Packets[("starr_packets<br/>id (PK), packet (bytea V8)")]
            Summaries[("starr_summaries<br/>claim_id (PK), status, review_status,<br/>bill_keys, officer_events, metrics...")]
        end
        Local[("3. Local Fallback<br/>CLAIM_DIR (.claims/*.bin)")]
    end

    UI -->|"HTTP JSON / Multipart"| API
    Eval -->|"POST/GET /api/eval/claims"| API

    API --> Multer
    API --> Docs
    API --> Rules
    API --> Store
    API --> Worker

    Docs -->|"Eval mode URL fetch"| FileHost
    Worker -->|"Structured page extraction"| Gemini
    Worker -->|"Policy lookup & submission"| SOAP
    Worker --> Recon
    Recon --> Rules
    Recon -->|"Lightweight bill_keys"| Store
    Worker -->|"Atomic packet + summary save"| Store

    Store -->|"Atomic TX (BEGIN/COMMIT)"| Packets
    Store -->|"Atomic TX + SQL queries"| Summaries
    Store -.->|"Dev fallback only<br/>(never silent when PG configured)"| Local
```

---

## 2. Claim Intake & Automated Processing Flow

```mermaid
sequenceDiagram
    autonumber
    participant Caller as Officer UI / Eval Caller
    participant API as Express (server.mjs)
    participant Docs as documents.mjs
    participant Store as store.mjs (PG)
    participant Worker as jobs.mjs
    participant Gemini as gemini.mjs
    participant SOAP as soap.mjs
    participant Recon as reconcile.mjs

    Caller->>API: POST /api/claims/upload (or /api/eval/claims)
    opt Evaluation URL mode
        API->>Docs: downloadAll(urls) (public unicast IP pin, 12 MB cap)
    end
    API->>Store: getSummary(claim_id) (digest idempotency check)
    alt Claim ID exists with different digest
        API-->>Caller: 409 Claim ID conflict
    else Claim ID exists with same digest
        API-->>Caller: 202 { status_url } (idempotent replay)
    else New claim
        API->>Docs: prepare(files) (PDF->JPEG, resize <=2000px, SHA-256 page dedup)
        API->>Store: save(claim) [TX: upsert starr_packets + starr_summaries]
        API-->>Caller: 202 { status_url }
        API-)Worker: worker.process(claim)
    end

    Worker->>Store: save(status="processing")
    Worker->>Gemini: extract(pageAssets) (temperature=0, JSON schema)
    Gemini-->>Worker: validated { pages, lines }
    Worker->>Store: save(saved_steps=["extraction"], packet checkpoint)
    Worker->>SOAP: GetPolicy(policy_number)
    SOAP-->>Worker: policy rules & sum insured
    Worker->>Store: getBillKeys() [SQL: starr_summaries only]
    Store-->>Worker: lightweight [{ claim_id, bill_keys }]
    Worker->>Recon: reconcile(claim, packet, policy, candidates)
    Note over Recon: Field conflicts, impossible dates,<br/>total mismatch, cross-claim duplicate_bill,<br/>adjudicateClaim()
    Recon-->>Worker: result + fraud_flags + billKeys
    Worker->>Store: save(status="ready", revision=1, audit event)
```

---

## 3. Officer Review, SOAP Submission & Reconcile-Only Flow

```mermaid
sequenceDiagram
    autonumber
    participant Officer as Claims Officer UI
    participant API as Express (server.mjs)
    participant Store as store.mjs (PG)
    participant Worker as jobs.mjs
    participant SOAP as soap.mjs (Core Sandbox)

    Officer->>API: PATCH /api/claims/:id/owner (expected_owner, owner)
    API->>Store: getClaim(id) [LRU cache -> starr_packets]
    API->>Store: save(owner updated + officer_event)
    API-->>Officer: 200 { claim_id, owner }

    Officer->>API: POST /api/claims/:id/review (approve / override / correct / request_evidence)
    API->>Store: getClaim(id)
    API->>Store: save(revision+1, review record, officer_event)
    API-->>Officer: 200 { revision, review, adjudication }

    Note over API: POST /submission requires X-Officer-ID === owner (403 otherwise)

    Officer->>API: POST /api/claims/:id/submission
    API->>Store: save(submission.state="queued", request_id, sends=0)
    API-->>Officer: 202 submission
    API-)Worker: worker.submit(claim, send=true)

    Worker->>SOAP: GetClaimStatus(claim_id)
    alt Not yet recorded & sends == 0
        Worker->>Store: save(sends=1 checkpoint)
        Worker->>SOAP: SubmitClaimDecision(request_id, decision, amount)
        SOAP-->>Worker: { ReferenceNumber, Status: "RECORDED" }
        Worker->>Store: save(reference, receipt_status)
        Worker->>SOAP: GetClaimStatus(claim_id)
    end
    SOAP-->>Worker: { status: "DECIDED", reference, amount }
    Worker->>Store: save(state="reconciled" | "conflict", audit event)

    Note over Officer,SOAP: Later reconcile-only check never re-sends SubmitClaimDecision
    Officer->>API: POST /api/claims/:id/submission/reconcile
    API-)Worker: worker.submit(claim, send=false)
    Worker->>SOAP: GetClaimStatus(claim_id)
    Worker->>Store: save(attempts+1, sends unchanged, audit event)
```

---

## 4. Storage, Lazy Loading & Backfill Design

| Table / Store | Purpose | Access Pattern |
|---|---|---|
| `starr_packets` | Immutable V8-serialized full claim packets (source JPEG buffers, OCR words, revisions, full audit trail) | Lazy-loaded by `id` on demand; cached in bounded LRU (`PACKET_CACHE_SIZE`, default `8`) |
| `starr_summaries` | Lightweight indexed row per claim (`claim_id`, status, review status, amounts, dates, `fraud_flags`, `bill_keys`, `officer_events`, `digest`, submission recovery fields) | Drives queue pagination (`LIMIT`/`OFFSET`, default `10`, max `100`), parameterized filtering, whitelisted sorting (`claim_id` tie-breaker), metrics, duplicate detection, and job recovery |
| `users` | Auth user records (Drizzle schema) | Managed via `src/db/schema.ts` |
| `.claims/*.bin` | Local development fallback | Used only when neither `SQL_*` nor `DATABASE_URL` is configured |

**Key reliability guarantees:**
- **No startup full-packet scan:** Server binds immediately; `/health` responds without loading packets.
- **Resumable, missing-only backfill:** First `/api/*` request (excluding `/api/session`) queries `starr_packets LEFT JOIN starr_summaries WHERE s.claim_id IS NULL` in small batches (default `5`), deserializing one packet at a time and inserting with `ON CONFLICT (claim_id) DO NOTHING` so newer summaries are never overwritten.
- **Atomic writes:** Every `save()` updates both `starr_packets` and `starr_summaries` inside a single PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`).
- **Bounded retries:** Transient read errors and idempotent backfill inserts retry up to 3 times with exponential backoff and 30s timeouts; permanent/schema errors fail fast (`503`) with no silent fallback to local storage.

---

## 5. Repository Module Map

- `server.mjs` — Express 5 routes, upload limits, error handling, static serving of `frontend/dist`.
- `server-data.mjs` — Deterministic policy adjudication rules (`adjudicateClaim`).
- `runtime/documents.mjs` — Safe IP-pinned URL downloads, PDF-to-JPEG rendering, resize/compression, SHA-256 page deduplication.
- `runtime/gemini.mjs` & `runtime/prompt.mjs` — Gemini extraction prompt, strict JSON schema, response validation.
- `runtime/reconcile.mjs` — Field evidence selection (`currentResult`), fraud checks, cross-claim duplicate matching, eval projection.
- `runtime/soap.mjs` — Sandbox-pinned SOAP client with session caching/refresh, XML validation, and mismatch verification.
- `runtime/jobs.mjs` — Serialized background queue for claim extraction and write-once SOAP submission/reconciliation.
- `runtime/store.mjs` — Dual-table PostgreSQL store, LRU cache, backfill, parameterized SQL queries, metrics, and local `.claims` fallback.
- `src/db/schema.ts` — Drizzle PostgreSQL schema definitions (`starr_packets`, `starr_summaries`, `users`).
- `frontend/src/` — React + TypeScript workbench (`ClaimsTable`, `ClaimDetail`, `DocumentViewer`, `Adjudication`, `OfficerActions`, `Submission`, `AuditTrail`, `ClaimUpload`, `Operations`, `ClaimChat`).
