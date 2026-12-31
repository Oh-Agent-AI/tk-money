# Conservative model JSON repair: controlled source review pilot

## Actual bug and safe boundary
The local Strata structured response API returned HTTP 502 structured_output_failed for invalid delimiter and output-length cases. A 502 response did not include the malformed full model output; repair cannot recover bytes never returned. In this isolated test, raw chat completion output is collected (no provider-side strict response_format), then parsed/repaired by the host. Only compact article-production@2.2.0 review receives this deterministic parser and strict domain-schema validation. Existing other runtimes and historical kits remain unchanged.

## Script
`node scripts/repair-model-json.mjs <raw-response.json>` (Node 22.18 tested). Repaired JSON stdout, SHA and edits stderr. No overwrite, no network, no evaluation, no semantic approval.

Allowed: single complete JSON code fence/BOM; trailing comma; missing comma at clear complete-token boundary; literal newline/tab/carriage return inside string (escaped without changing the decoded character). Strictly reject duplicate/unsafe keys, malformed quote/escape, ambiguous adjacency, missing colon, incomplete value or enclosure, mixed prose/fragments, nonfinite number. Bounded 128 KiB, depth 48, at most 12 edits. UTF-16 original-offset edits are replayable.

Review schema is strict (Zod, no coercion/defaults), requires complete candidate/review/boolean and validates types before original sourceIndexDigest, immutable segment references, full source hashes/offsets, claim coverage, seven rubric, independent session receipt, duplicate and approval gates. Negative verdict remains negative. The host run receipt records original/repaired SHA and exact allowed edits. Previously rejected outputs are not retroactively accepted.

## Real evidence
- 34 parser/schema tests; simulated full-host malformed review pass and repairable negative review reject; combined 63 targeted assertions all pass. Node/Web typechecks pass.
- CLI demo repairs one missing comma and one trailing comma, preserves reviewPassed:false.
- BEAR4090 remote real source task task_6d4681259517/run_e972f2633a27 fed actual from:task artifact into article task task_0db240ab3c05. Three real local Strata calls (HTTP200 stop, 321/174/2049 completion tokens), total test 39.092 s. Review raw JSON was already valid: audit 0 edits, identical SHA. This validates actual raw-output path, not a claim that a real malformed output was successfully repaired. Candidate and all six claims passed host gate and manual QA verified its four school admissions points precisely. Task remains review, no production acceptance; publishing/external effects 0. The model transport is an isolated test-only direct HTTP adapter, not a completed native DSH integration.

## Separate DSH model capability finding
Bundled 0.3.0-rc.3 @deepseek-ai/dsh-llm-deepseek defaults.ts declares DEFAULT_CONTEXT_WINDOW=1_000_000 and DEFAULT_MAX_TOKENS=256_000. model-info.ts uses configured model.contextWindow or provider.defaultContextWindow. Strata actual compact-256k-8 launch config --max-context 262144. Oh Agent Work existing DshProviderConfig IPC only exposes Base URL, not model-specific capacity. Thus for unconfigured Qwen routes DSH can overestimate context; must explicitly register/model-bind contextWindow=262144 and bounded output tokens, policy for headroom/compaction, verify the returned contextWindow at actual ACP session. Do not change actual global DSH settings until operator approves/isolated verification. This is separate from the earlier direct HTTP structured_output_failed errors, whose input did not approach 256K.
