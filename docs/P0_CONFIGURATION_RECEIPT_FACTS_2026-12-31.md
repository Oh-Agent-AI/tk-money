# P0 follow-up — configuration proposal is not applied configuration
Reproduced from 626be89104e75ea4ffe11d8520b20bca590c6c1e. No real model call, production changes, push or merge.

Previous Manager action executor correctly recorded applied for a sealed configuration proposal and reason said settings had not changed. But renderTurnActionFactsSection treated every other applied action as "已生效", displaying a contradiction. Existing generic lifecycle/plan/memory claim guards did not verify a configuration submission claim with no receipt. The live probe also labeled computed duration as observed.

## Minimal correction
- Detect configuration action by canonical proposal kind or trusted structured receipt kind. A valid applied configuration proposal requires structured proposal/approval IDs and digest; it is now explicitly historical "已提交配置提案（提交时待你确认；本次提案未修改真实设置）". Missing proof is unknown, not applied. approval_required without a sealed record is "尚未提交配置提案，需要授权"; conflict/rejection remain unexecuted.
- Configuration narrative checks against same-turn actual receipts, not model's self-report. Explicit unsupported submission/effect assertions receive host-based wording; legitimate "已提交配置提案，等你确认" with actual frozen proposal stays visible. Missing receipt states unknown; actual structured receipt always remains attached. Real CEO confirmation is separate existing trusted chat decision path, whose distinct audit effect shows actual applied settings, and replays remain historical proposal receipts. Current-state answer with a real configuration read is not treated as a new effect claim. This is narrow phrase guard plus deterministic fact rendering, not comprehensive natural-language truth checking.
- Number validator intentionally unchanged: observed requires sourceRef, derived requires formula, it does not infer semantics. The exact computed 8-hour probe-style claim passes current shape validation even with observed label; documentation regression proves the limitation. Future fact-aware claim provenance is separate.

## Tests
Real ManagerTurnRunner with synthetic CLI runs no provider. Project configuration tests verify valid pending text retained and falsely applied/started suppressed; stale/no-receipt/no-receipt-effect suppressed, no new cards or settings; valid current-config read after real CEO chat confirmation retained; actual pending/CEO confirmed effect and immutable replay, changed-content duplicate conflict; pure fact renderer approval_required/rejected/conflict/malformed applied status words. Existing reject/approval/cross-project/version fences remain unchanged. No external actions.

Actual final regression: four files, 98 passing tests, 20.71 seconds; Node/Web tsc both exit 0. No model calls.
