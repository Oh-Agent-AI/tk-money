# R5/R6 Knowledge Factory — staged acceptance
Date: 2027-01-01. This is a candidate, not a production deployment.

## What is implemented
- `knowledge-production@1.0.0` is a normal external Pack, not a second TS workflow engine. Its five steps are source indexing, extract, independent compliance review, deterministic tool gate, and human accept. It uses the existing generic host, authority, content hash and reviewer policy.
- Frozen source artifact JSON includes source URL, original source/version date, source check date, review due date, effective-until, region, license, attribution, authorization ID and visible text. Gate normalizes Unicode NFC/line endings and indexes segments with UTF-16 offsets and hashes. A fact/condition/exception is exact extractive text, not an unconstrained generated summary; QA references verified fact indexes. Tags are reviewable labels, not unsupported factual claims. This is conservative segmenting, not a production semantic index/knowledge graph.
- Exact source version and registered human-reviewed bytes, both actual host receipts (author + compliance reviewer), quality-gate receipt, workflow accept dock and current task review/audit, output version/hash and file bytes are checked at staging. Caller supplies only project/run/item/document/editor. The existing v71 outbox stores an immutable exact consent snapshot; the separate knowledge approval is human-only. Remote HMAC request and independent local mirror reuse previous implementation. No new schema/table/installer, and no model-callable external effect.
- New method is staging-only: requires the live host receipt store and loopback test endpoint, and dispatch also forbids new candidate or revoke binding via production endpoint. It has no automatic IPC/Manager/production path.
- In v1 protocol, expiry suppresses local retrieval immediately; cloud has no expiry field and stays visible until an explicitly approved higher-version revoke. Never imply remote expiry was automatic. Production needs a compatible expiry protocol and independently trusted receipt importer or a revised authorization architecture.

## Evidence
Frozen excerpt from official DfE guidance for England (guidance version effective 2026-04-01, OGL v3.0; original publication date is distinct from this version date). Source:
https://www.gov.uk/government/publications/early-education-and-childcare--2/early-education-and-childcare-valid-from-1-april-2026
Only the short official excerpt is used, not a new live scrape. The fixture uses two distinct synthetic agent sessions, reviewed Python executed as a test double, **not** real model inference, production rootless worker isolation, or real human editorial approval. The actual coordinator, live receipt store, workflow and task review code, SQLite, HMAC, localhost signed HTTP, and actual AI我家 receiver code at b480f911f20e16953b0c47e0d4aac844a2befc63 are exercised. The test operator simulates a human confirmation explicitly and only locally.

Actual receiver bundling, source hashes and receipt evidence are provided separately (no key, no user data). Tests verify:
1. Unapproved candidates cannot enter the approved local retrieval index; foreign scope / wrong consent / nonhuman approval denied.
2. Candidate changed on disk cannot be confirmed; exact accepted bytes can continue.
3. Rev1 remote commits then connection dies; outbox stays unknown; exact retry receives duplicate. Local + remote search find the source.
4. Rev2 new run and review replaces rev1, duplicate staging rejected; local expiry suppresses current record without falling back. Remote still visible until explicit revocation.
5. Rev3 higher-version revoke immediately suppresses local retrieval and after real signed receiver receipt suppresses remote retrieval.
6. Prior v70/v71 outbox and mirror tests retain compatibility.

Reproduce the opt-in integration using a localhost wrapper around the exact aiwojia-web knowledge POST route and SQLite Ledger (see QA helper/evidence). Set `R56_ACTUAL_RECEIVER` to absolute helper path, `R56_EVIDENCE_FILE` for JSON receipts, `KNOWLEDGE_TEST_RECEIVER_BUNDLE` to actual compiled receiver, then run:
```
node --experimental-sqlite node_modules/vitest/vitest.mjs run src/utility/__tests__/knowledge-production-pack.test.ts src/utility/__tests__/knowledge-sync-outbox.test.ts --maxWorkers=1 --minWorkers=1
node node_modules/typescript/bin/tsc --noEmit -p tsconfig.node.json
```

## Not accepted / follow-up
Actual continuous source collection and extraction model quality, cross-host signed trusted-worker receipt import, production cloud expiry, remote Agent answer prompt integration, batch scheduling, real human editorial UI, and new end-to-end production writes are NOT accepted here. The receiver was local and isolated, using random disposable test key; production knowledge unchanged. No deployment, push, merge to dev/main, or production publishing. R4 integration is separate. New source acquisition should use the already approved fixed-source collector (clock/network constraints must continue fail-closed), not arbitrary web/URL input. A graph database and embeddings are not needed for this single-source correctness stage.
