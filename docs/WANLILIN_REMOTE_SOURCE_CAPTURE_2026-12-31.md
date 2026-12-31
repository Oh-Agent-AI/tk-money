# Wanlilin remote official-source collection pilot (2026-12-31)

## Scope
- The existing local `govuk_source_capture` task keeps its exact school-admissions policy, current Run/WorkOrder checks, two verified output files and human source-review gate.
- An optional device-owner-controlled transport uses SSH to the VPS. The app does not receive a root password, API key, or arbitrary URL from the model. The dedicated `wl-source` account is password locked; its ED25519 authorized key has `restrict,command="/usr/local/libexec/wanlilin-source-capture"`. No new public listener, forwarding, shell access, or write endpoint.
- The server program supports five fixed GOV.UK commands for the pilot; **only the school source is wired to the existing OAW task executor in this increment**. Do not imply that the other four have been run through the article Kit, or that publication/RAG synchronization is complete.
- DNS all-results public checks, IPv4 pinning with TLS server-name validation, peer check, GET only, zero redirects, 1 MiB cap and 22s server deadline. One active capture at a time. No browser, login, cookies, page-script execution, or arbitrary HTTP.

## Operator setup
Install the Python script with LF bytes under /usr/local/libexec/wanlilin-source-capture, root-owned mode 0755. Use a dedicated unprivileged account and restricted public key, never root credentials. Pin the VPS ED25519 host key after out-of-band verification. Set the three variables only in the OAW process environment:
- ADE_GOVUK_REMOTE_SSH_HOST
- ADE_GOVUK_REMOTE_SSH_IDENTITY (absolute path)
- ADE_GOVUK_REMOTE_SSH_KNOWN_HOSTS (absolute path)
All absent preserves direct local HTTPS. Partial configuration, network or receipt failure fails closed; no automatic fallback to an untrusted proxy. The test key was generated on BEAR4090 and is outside the repository; do not share or commit it.

## Acceptance
- VPS public DNS returns 151.101.* public addresses; five fixed GOV.UK pages returned 200, exact SHA verified on BEAR4090 over SSH, total payload about 420 KB. Server-side capture 59–224 ms in the subsequent device test; four other sources are transport receipts, not article candidates.
- A redirected old working-childcare URL correctly failed closed; the official canonical path /free-childcare-if-working/check-youre-eligible was configured explicitly.
- Unauthorized SSH command `id` returned exit 2 (not executed).
- Actual temporary SQLite task_7d0d2867f9bc, run_eefaec7c1c17 succeeded through original runTaskExecutor, produced sourceMaterial + sourceEvidence, both byte hashes verified; task remained review, no automatic acceptance or publication. Raw bytes 86477, 4656 extracted chars; raw SHA c14e4f424f7a7208524d4a25c7d3d4d1cc25a8887bb9464774cd0de41bb810d9; material SHA d13b883e0ec02f9250c4a4c4d3648b16df17bb0d523c21ed0cf65bc916ec1888. The opt-in real test uses a separate, owner-approved QA fixture, not a production grant.
- 23/23 targeted tests with both actual network tests enabled; node/web type check passed; normal run 21/23 passes and two opt-in network tests skipped. Existing site HTTP 200 before/after capture; VPS ~2 GiB available memory.
- Next: extend exact per-task policy registry to the remaining pilot sources, make operator transport configuration a real Manager-approved configuration domain, complete independent article review 502 diagnosis, and wire authenticated publishing/RAG interfaces. No direct changes to dev/main or the existing running app.
## Increment 2 - five exact per-task source policies

All five fixed sources now use the same original OAW host executor; the exact command and URL come only from a registry lookup of the persisted CEO-approved task policy. Unknown purposes and cross-source receipt replay are rejected. Planner advertises the exact registry URLs. No arbitrary URL input, task credential or new tool path.

Real BEAR4090 acceptance: 5 isolated claimed tasks and runs, each succeeded with two verified artifacts, all five tasks remained in review. 10 SHA-verified outputs, no human/source approval was synthesized and no posting. Source IDs: school task_4762003a2b52/run_b2887bb70ec8; homeEducation task_0734a01ef7c6/run_a584f6d46029; childcare task_212c0c13c69e/run_a4b1f0e65f56; schoolMeals task_56d3a78ebb57/run_25d765c3cf97; workingChildcare task_ffc144d10a30/run_2217f8070e9e. Actual real host tests 24/24, existing artifact handoff 30/30, both TypeScript checks passed. Full article production/independent review and cloud posting/RAG remain separate gates.
