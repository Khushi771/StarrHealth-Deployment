# Protected deployment and operational checks

## Choose a boundary

| APP_MODE | Access | Intended data |
|---|---|---|
| local (default) | Loopback workbench, self-reported officer IDs, optional eval routes | Synthetic development only |
| demo | Open workbench and evaluation hook with a shared Demo officer and sandbox SOAP endpoint | Public synthetic hackathon submission |
| evaluation | Health and the two evaluation routes only, no decision submission worker | Isolated synthetic grader |
| production | HTTPS workbench with sign-in and roles. Evaluation and OpenAPI routes disabled | Protected pilot after independent approval |

Use a distinct Compose project, credentials and PostgreSQL volume for each.
The API and worker check a persistent database mode marker before processing.
Existing unmarked claim tables may be adopted only by local mode. Never
point an evaluation process at a real claims database. The grader contract
remains anonymous. Restrict its ingress to the organizers and cap provider
spending. Serve only the evaluation API behind the grader's HTTPS ingress.

For evaluation mode, copy `.env.example` to `.env.evaluation`, configure
synthetic credentials and separate ports, and set `APP_MODE=evaluation`
and `ENABLE_EVAL=true`. Start with
`docker compose --env-file .env.evaluation -p starr-eval up -d --build --wait db api worker`.
The API stays on loopback until an ingress is configured.

## Protected pilot

Use Compose 2.24.4 or newer and a separate host or project. Keep the
workbench on loopback while testing. The production overlay removes the API
host port, puts PostgreSQL on an internal network, and exposes HTTPS at
127.0.0.1 on TLS_PORT. Port 8080 inside the frontend is used for health
checks. Never publish it directly. Internal service connections use the
isolated Docker network without TLS. Use protected networking or mTLS if
the deployment spans hosts.

1. Copy `deploy/production.env.example` to `.env.production`. Set the
   exact HTTPS PUBLIC_ORIGIN without a trailing slash. Provide a certified
   hostname and a matching certificate. Keep the overlay in every production
   command. Do not enable evaluation.
2. Set SOAP_ENDPOINT_URL, SOAP_USERNAME and MODEL_GATEWAY_ORIGIN. The latter
   must accept the Gemini-compatible generateContent path and x-goog-api-key
   header. Configure exact comma-separated hostnames in APPROVED_INDIA_HOSTS.
   The supplied sandbox and the default public Gemini hostname are blocked.
   Provision a compatible approved model. Do not use real claim data to
   discover whether a provider supports the required region.
3. Have the client's infrastructure and privacy owners verify processing,
   storage, model retention, backups, logs, subprocessors and failover within
   India. Restrict outbound traffic to the approved services at the network
   layer. Only then set INDIA_RESIDENCY_VERIFIED=true. This is an operator
   attestation. Hostname checks do not establish physical residency.
4. Install the three reviewed PDF wordings in `data/policies`. Provision
   `SECRET_DIR` from an approved secret store. Supply files named
   `bootstrap_password`, `application_password`, `model_key`, `soap_password`,
   `tls.crt`, `tls.key` and `accounts.json`. Use distinct random database
   passwords. The bootstrap account initializes a non-superuser application
   role. Rotating a file alone does not update existing PostgreSQL passwords.
   Restrict ACLs to the administrator and relevant container UIDs. The API
   and worker run as UID 10001. The Nginx and Postgres users need access to
   their respective files. Verify permissions after secret rotation.
5. For a small pilot, provision each named account below on the trusted
   host with backend dependencies installed. Provide passphrases at the
   prompt. Re-running the command on an ID replaces its credentials and
   role. Removing an ID from the file revokes it at the next API recreation.
   Recreate the API after every account change, including revocation.

```sh
mkdir -p secrets
chmod 700 secrets
PYTHONPATH=backend .venv/bin/python -m app.core.accounts secrets/accounts.json officer01 officer
PYTHONPATH=backend .venv/bin/python -m app.core.accounts secrets/accounts.json audit01 auditor
docker compose --env-file .env.production -p starr-prod -f docker-compose.yml -f compose.production.yml config --quiet
docker compose --env-file .env.production -p starr-prod -f docker-compose.yml -f compose.production.yml up -d --build --wait
```

The app uses Argon2id passphrase hashes and a secure HttpOnly SameSite
session cookie. Session tokens expire after 30 minutes, a replacement
login or sign-out. Only one API process is supported because sessions are
in memory. An API restart signs everyone out. State-changing requests
require the configured Origin. Nginx limits sign-in attempts and API
requests. The signed-in user controls audit attribution. A conflicting
officer header is rejected. Officers must own claims before changing
network status, reviewing or submitting. They can upload, claim unassigned
work and retry failures. Auditors can read all claim and audit data but
cannot modify claims or invoke chat. The built-in roles are queue-wide.
Require SSO/MFA, narrower access policies, centrally managed sessions
and tested account revocation before broader rollout.

## Backup, restore and release

Run `.venv/bin/python scripts/check_production.py` from the root with
OpenSSL, Docker, Argon2 and httpx installed. It creates a random isolated
project with temporary credentials, a one-day test certificate and dummy
provider hosts. It verifies HTTPS, session behavior and isolation, restores
a fresh database dump in a separate database, then removes only its own
project. It never calls an external claim provider. The existing
`scripts/check_install.py` separately tests synthetic packet persistence.

For real operational recovery, use encrypted India-hosted storage and a
restricted backup account. Schedule encrypted custom-format pg_dump
backups, retain the pinned policy files and configuration versions, and
manage secrets separately. Restore with pg_restore --exit-on-error into an
isolated database with the same roles. Keep the worker and external writes
disabled. Compare claim, page, event, revision and submission counts and
sample evidence against known records. Reconcile in-flight SOAP request IDs
before starting a single worker. Record restore time, data loss window and
operator approval. Rehearse with a representative archive before go-live.

Frontend and Uvicorn access logs are disabled. The existing audit ledger
records workflow changes, not a complete log of record reads. Configure
restricted access monitoring, retention and incident response before
launch. The overlay does not provide disk encryption, external firewalls,
automated backup scheduling or residency certification.

## Hackathon deployment on Railway and Vercel

This is a public synthetic demo. A Railway region and the model's free tier
do not establish India residency. Do not use policyholder records.
Confirm a Railway Free workspace or an unbilled trial with credits left,
a personal Vercel Hobby team and an unbilled model project. Do not upgrade.
If the trial restricts outbound calls, verify the account before judging.
The worker polls PostgreSQL even while the queue is empty, so check remaining
usage before judging and stop demo services afterward.

1. Run `python scripts/stage_cloud.py` from the root. The printed directory
   contains the Docker build context for both API and worker. Only upload
   this directory. Keep the three supplied wordings in `data/policies`.
2. Create a private Railway database using `pgvector/pgvector:pg16` with a
   persistent volume on `/var/lib/postgresql/data`. Use a new database
   password. Use Railway variable references for POSTGRES_HOST (private
   hostname), POSTGRES_USER, POSTGRES_DB and POSTGRES_PASSWORD on both
   application services. Use the default internal PostgreSQL port 5432.
3. Set APP_MODE=demo, ENABLE_EVAL=true, GEMINI_MODEL=gemini-3.1-flash-lite,
   SOAP_ENDPOINT_URL=https://d1zpa9eaxy19y4.cloudfront.net/core and add
   SOAP_USERNAME, SOAP_PASSWORD and GEMINI_KEY as server-side variables.
   Enable ENABLE_CLAIM_CHAT and ENABLE_CLAUSE_LLM only within model quota.
4. Start API first. Its default command reads PORT. Check `/health`, then
   deploy the worker with start command `python -m app.worker`. Only the
   API needs a public HTTPS domain. Keep one replica for each service.
5. Run `npm ci && npm run build` in frontend. From the root run
   `python scripts/stage_cloud.py --vercel https://YOUR-API.up.railway.app`
   with the actual lowercase Railway hostname. Deploy the returned static
   directory on Vercel with no build command. No client secrets are needed.
6. Run `python scripts/check_public.py https://YOUR-SITE.vercel.app --packet sample.json`
   with a synthetic evaluation request containing reachable HTTPS files.
   This creates a claim and polls through the public proxy until ready.
   Use a distinct claim ID. A successful response checks the contract only,
   not adjudication accuracy. Check the largest expected upload separately.
