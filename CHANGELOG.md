# Changelog

## 2026-12-27 • Deployment submission

- Added paginated PostgreSQL summaries, lazy packet reads and transient read retries to reduce queue startup work.
- Verified the public evaluation contract and a synthetic SOAP submission with a second reconciliation and one write.
- Aligned the Node workspace dependencies with the lockfile and removed legacy scaffolding and unused seeded claims.
- Added six paired admission-date checks in [runtime/m7.test.mjs](runtime/m7.test.mjs). See the [results](README.md#m7--admission-date-rollout).

## 2026-12-25 • M7 policy amendment

Starr Health requested day-care coverage and additional cost sharing outside its network for the new policy year. Admissions from 1 January 2027 use the day-care room deduction waiver and a 15 percentage point non-network co-pay, capped at 30% combined. Earlier admissions retain the previous room and network rules. The evaluation response includes claim_type.
