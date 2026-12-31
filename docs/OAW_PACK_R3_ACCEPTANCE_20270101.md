# OAW R3 Article Production Pack acceptance

Base `f407dd74c2ea0ed8909e9f7247ec2d00925d8ff7`. All changes are in the isolated R3 worktree.

## Install and execution

1. Copy the complete `packs/article-production@3.0.0` directory to `<registered-project-root>/.oaw/packs/article-production@3.0.0`. Inspect it with `inspectProjectPack` and record a trusted, project-scoped approval for the exact returned Pack reference. The catalog checks the lock and rejects modified bytes, duplicate identities and claims to existing built-in versions.
2. Through trusted host assembly, provide the project approval source, immutable artifact reader, project authority, restricted session port and approved Python sandbox. Admit the exact `article-index@3.0.0` and `article-gate@3.0.0` executors and the required capabilities. Set the project's explicit compliance runtime, endpoint and model binding. The approved runtime adapter resolves the portable Python runtime name to the pinned local build. Preview and start bind that digest and the compliance configuration to plan confirmation.
3. Supply JSON-encoded ArtifactRefs in `sourceMaterial` and `sourceEvidence`. Map the approved capture outputs to the `article.material@1` UTF-8 and `article.evidence@1` JSON schemas in the trusted version reader. The Pack takes the exact captured bytes and one evidence record. It checks metadata, eligibility, freshness, the material digest and every exact segment reference. The locked public source profile data describes the existing capture profiles. The existing acquisition task still owns grants, DNS and peer validation, TLS, limits, cancellation and capture registration.
4. Call `getProjectWorkflowHost(...).previewPack` with the approved Pack and exact Kit identity, confirm the compiled plan, then call that same host's `coordinator.startRun`. The existing coordinator runs the index, extraction, draft, independent review and validator. The independent reviewer uses a separate session from the author and the exact project role binding. The host checks the observed model and links the writer's receipt to the candidate sent for review.
5. The isolated checker returns its technical verdict. The host derives `reviewPassed`, binds the tool result to the exact reviewed candidate, and generates `qualityReceipt` from trusted execution evidence. The receipt binds the run, item, revision, Pack, runtime, checker program, staged source refs, stdin/stdout, upstream session receipts, and candidate and report digests. The technical pass opens an existing human-review dock bound to the receipt digest. Only an allowed approval action lets that candidate proceed to settlement. The host checks same-project title and body fingerprints during settlement before registering artifacts.

The v1, v2, v2.1 and experimental v2.2 definitions and built-in lookup stay in place. The new host paths are driven by Pack declarations. The v3 distribution contains its Kit, Skills, wire schemas, source profile data and Python checker. The checker uses a strict ISO retrieval timestamp and closed JSON shapes for model candidates and reports. Publishing and knowledge sync remain R4.

## Mixed-version duplicate screening

The approved manifest declares each fingerprint as a published JSON string output, a direct string field, a validator output port, and the fixed `strip-punctuation-js-whitespace-lowercase-sha256` algorithm. The host parses the JSON string strictly, removes Unicode punctuation and JavaScript whitespace, lowercases the remaining text, then hashes its UTF-8 bytes with SHA-256. This uses the same normalization as v2.1. The host generates both digest ports and binds them in the quality receipt. A validator that supplies either digest port is rejected.

Settlement compares completed v3 outputs within the project and Kit lineage, including other v3 runs of the same task. For older versions in that lineage, it reads only linked candidate outputs from other tasks. It verifies the output's canonical JSON string, digest, type, revision and legacy UTF-16 length. It also checks the asset's project, task, version and workflow provenance, then verifies the bounded text file against the registered hash and the legacy output bytes with their trailing newline. The row and file limits are 256 KiB each. The host computes both historical fingerprints on demand within the settlement transaction. Matching either field produces `PACK_DUPLICATE_OUTPUT`. Missing or unverifiable evidence produces `PACK_HISTORICAL_DUPLICATE_INDEX_REQUIRED`. Verified nonduplicates can proceed without a database backfill.

## Verification

macOS x64 with the existing Node 24.22.3 PATH, pnpm 10.34.10, Python 3.9.1 and the read-only dependency symlink. The R3 host test copies and approves the checked-in distribution, discovers and previews the installed Kit, executes the exact Python bytes, and verifies the settled artifact and SQLite output receipt. The model replies, session identities and approvals are synthetic. The local Python sandbox double is a byte transport for the test and provides no isolation evidence.

Gold checks compare the existing v2.1 accepted and rejected fixtures and exact resolved evidence. Additional cases cover UTF-16 segment boundaries, mismatched or expired capture bytes, forged hashes and offsets, foreign/stale/unknown and duplicate refs, malformed output, reviewer session reuse and model mismatch, attempted self-approval, invalid human actions, duplicate candidates, revoked capability, and an attempted subject replacement. Historical tests cover built-in versions, the stored v3 projection after disabling the Pack, and settlement across mixed histories.

Fixture run `p-demo:article-production:8fa060bad146dc9e`, item `article`, revision 1. The writer uses `session-2` and the synthetic compliance reviewer uses `session-3`. The approved fixture run delivered `articleCandidate@1` and persisted its quality receipt with these SHA-256 values.

| Bound bytes or value | SHA-256 |
|---|---|
| Pack manifest | `afe9fedaafededa27021449acd11113e7f58c7a193b5cb9ad7513d471e70df42` |
| Pack content | `9feef95bac429b1ba1aa296e140c812f1b4554a93d4d9a83724149a50281468c` |
| Captured material fixture | `51b4333176d8f383ce5f21c7d774be9b7b3d7e0773c296d1eeb4dc657b019af4` |
| Source evidence fixture | `ce27b166bb6e2906a380a734334486e29725963cfe3086519506b1465ea3b129` |
| Validator program | `a196446e38ed81a90d69db457ca1852e15ae04dd9d871dfc328eb3f23dfe5c47` |
| Validator stdin | `7ce43cfed3eb3fa26b64bd08b18f42afe72196d80d66c8de5034af3fde815b31` |
| Validator stdout | `edd2e5aabe9a79f8f68d6010494aa3902417dfef6b1b05d7c496a2b8dd178d22` |
| Candidate artifact | `986ebefae7d694eb2c246df06334d5f9d42190790cb784780ae2f92754bf5f59` |
| Resolved report | `4609176ce01950614db39c8df596f1b1c9d782ce05f00a901fc41675bb7dfbfc` |

```sh
OAW_R3_TEST_EVIDENCE=1 pnpm test --maxWorkers=1 src/utility/__tests__/{article-production-pack,article-review-v2,article-review-segments,article-review-compact,article-step-encoding,publish-a1-article-review,pack-execution,pack-reviewer,pack-docker-sandbox,project-pack-catalog,govuk-source-adapter,govuk-source-task,hc-08-browser-source-authorization,hc-08-browser-source-approval,v15-04-confirmation,v15-04-receipts,v15-05b-run-records,v15-05d-d3-deliverables,v15-05d-kit-catalog}.test.ts
pnpm test --maxWorkers=1 src/utility/__tests__/{v15-04-run,v15-05c-host-registry}.test.ts
pnpm run typecheck
git diff --check
```

The initial implementation’s focused run passed 239 tests in 19 files, including 27 R3 tests. Four opt-in tests were skipped (two real Docker and two real source probes). The graph and host registry run passed 10 tests across two additional files. Node and Web type checks and the diff whitespace check passed.

The initial combined run also included `v15-05a-delegation-port.test.ts`. Its fake-driver session service needs a localhost listener. The sandbox returned `listen EPERM: operation not permitted 127.0.0.1`, causing 32 failures in that file. The escalation request to run it with loopback access returned `Rejected("approval request failed")`. The focused green run omits that file. The full repository test suite and application build were outside the requested verification scope.

The mixed-history follow-up covered title-only and body-only duplicates across v1/v2/v2.1/v2.2, a nonduplicate handoff, same-task rework, and exclusion of unregistered and cross-project rows. It also covered row and file tampering, missing files, foreign and wrong asset links, version mismatch, oversized and malformed candidates, and a validator attempting to supply a fingerprint.

```sh
pnpm test --maxWorkers=1 src/utility/__tests__/{article-production-pack,pack-execution,project-pack-catalog,v15-05d-d3-deliverables}.test.ts
pnpm test --maxWorkers=1 src/utility/__tests__/article-production-pack.test.ts -t 'registered|legacy|historical|uniqueness'
pnpm run typecheck
git diff --check
```

The four-file run passed 113 tests with two real Docker opt-ins skipped. After the final settlement changes, the targeted rerun passed all 15 selected tests. Node and Web typechecks and the whitespace check passed. The follow-up used fixture databases and existing dependencies.

## Remaining scope

- The desktop planner, automatic source-to-Kit Task wiring, and production provider registration remain on the existing built-in path. The v3 host entrance needs an authorized caller to supply the captured ArtifactRefs and a production-grade restricted session provider. With the provider absent, the host refuses Pack model dispatch. The Mac run verifies neither real model calls nor desktop interaction.
- The settled output receipt remains readable from SQLite. The existing in-memory operation ledger and live graph are not restored as a resumable workflow after restart.
- MiniPC rootless Docker execution is pending. The Mac acceptance did not start Docker or call a source, model, production service, publisher or sync endpoint.

## MiniPC opt-in

Use the independently approved `OAW_R21_DOCKER_CLI`, `OAW_R21_CLI_SHA256`, `OAW_R21_DAEMON_ID`, `OAW_R21_ENGINE_VERSION`, `OAW_R21_RUNC_COMMIT`, `OAW_R21_CONTAINERD_COMMIT` and `OAW_R21_IMAGE_ID` for an already-running dedicated rootless daemon and an already-local reviewed image. The opt-in test runs the same locked Pack and synthetic model responses through the real R2.1 Docker adapter and prints the bound workflow receipt. [R2.1 runtime pins and admission](OAW_PACK_R21_ACCEPTANCE_20270101.md)

```sh
OAW_R3_REAL_DOCKER=1 pnpm test --maxWorkers=1 \
  src/utility/__tests__/article-production-pack.test.ts -t 'approved rootless Linux Docker runtime'
```
