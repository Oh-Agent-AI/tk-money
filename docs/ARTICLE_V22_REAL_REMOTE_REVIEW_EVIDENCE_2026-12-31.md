# Article-production 2.2: compact scoped review candidate (2026-12-31)

## Actual diagnostic
The cloud source collector is not the blocker: all five OAW source tasks succeeded with exact source/evidence bytes. The isolated real-model article harness uses the original confirmed plan, task dependency, WorkOrder, source artifact approval fixture, and from:task bindings; it calls the actual BEAR4090 Strata service through a test-only AgentSessionHandle (not a proven production-native DSH/CLI integration). No production account data or public postings.

| Run | Real outcome |
|---|---|
| V2.1 initial school | source and extract pass, draft HTTP502 structured_output_failed; malformed JSON, expected ',' delimiter at char 133 |
| V2.1 transport codec | extract/draft pass, review HTTP502 structured_output_failed: finish_reason=length even with 10,000 token cap; fail closed |
| V2.2 compact broad draft | all three HTTP200 stop, review 3,877 completion tokens, 43.246s; model verdict fail and missing evidence, one claim cites 11 segments (>8), correctly rejected |
| V2.2 compact focused draft | source->extract 274 tokens, draft 171 tokens, independent review 1,325 completion tokens/17.550s, all HTTP200 stop; actual workflow succeeded, task at review, 3 required outputs and six claims, no publication or production approval, 29.3s end-to-end |
| V2.2 editorial recheck | editorial clarification of overseas vs any region outside England; source/extract/draft pass; review HTTP502 invalid JSON at char 1714, correctly rejected. No further repeated calls or batch expansion. |

Human QA of technically passing draft found the phrase "目前居住在英格兰以外" can broaden official "from another country". The following recheck draft narrowed that phrase but introduced unsupported "志愿数量与录取概率无关" (original only says listing one school will not increase its chance). Neither draft is approved for publication. All review failures remain failures; one technical success does not establish semantic reliability.

## Implementation
- New article-production@2.2.0 distinct built-in kit; 2.0/2.1 historical versions unchanged. Manager default stays 2.1; 2.2 is explicit opt-in test.
- Compact sourceIndexDigest scoped to immutable source version; model returns short segment indexes and per-claim status/reason. Host expands all exact source metadata and full original SHA/UTF-16 offsets, stores compact raw report plus candidate digest, reconstructs and compares at acceptance, then reuses unchanged V2 claim coverage, seven rubric, source policy, date, duplicate, independent run/session and human review gate.
- Nested review objects accepted only for frozen V2.2 workflow and normalized into unchanged persisted string output contract; unknown/stale/duplicate/out-of-range refs and host-owned field injection fail closed.
- Test transport avoids asking extract/draft model to emit escaped outer JSON; wraps raw text losslessly, preserves provider output in receipt. Reviewer real structured schema/JSON remains provider-authored, no model result repair or fabricated evidence.
- Existing host tests verify clean candidate, contradicted and forged digest rejection; original writer/reviewer independent session receipt, same-project dedup and publish checks preserved. 71 targeted tests passed; both Node/Web typecheck passed. No production native routing, no full regression claim, no dev push/merge.

## Decision
Keep the versioned improvement in an isolated branch; do not promote to default or batch-run more articles on a single successful fixture. Next quality iteration: deterministic segmentation into exact candidate facts, per-claim bounded independent calls with simple typed enums and compact integer refs; aggregate coverage and hard gates in host, explicit human rework for uncertain items. Avoid one huge model-generated nested JSON, retain original immutable source, never guess facts or evidence. Publication and RAG synchronization still need separate authenticated integration/acceptance.
