# D5 work package D bounded adversarial verification

Run from the repo root on the MiniPC with the repository's existing dependencies and a Node.js version that supports `node:sqlite`.

```sh
pnpm test src/utility/__tests__/d5-adversarial-verification-d.test.ts
```

The suite runs three fixed unsigned 32-bit seeds (`0`, `0x5d`, and `0xd5d5d5d5`). Each seed interleaves the task and delivery sequences, then chooses additional repeat operations up to 24 steps. Each replay has a five-second elapsed-time budget checked between operations, with Vitest timeouts around the tests. The budget detects overruns between steps and cannot interrupt a synchronous SQLite call. The delivery engine uses a fixed logical epoch and advances two minutes per step, beyond the fixture's one-minute lease. The fixture opens one temporary SQLite file, closes and reopens it during reload steps, and closes the last connection and removes the directory on exit.

The verifier checks persisted task state, the single run fence and its identity, cancellation without a second transition, and constructor recovery of the interrupted run with a stop block. It attempts a claim before task execution approval and reuses the original claim snapshot after the successful claim and after cancellation. Seed zero cancels before a run can be created. The verifier repeats the same CEO authorization CAS and checks that the grant remains bound to the original task and proposal. It applies one priority patch at plan version 1 and tries a different priority using the stale version. The persisted plan version and priority must reflect only the original patch.

For delivery, the production store records the fixture message, and the production delivery engine calls a local driver that reports a missing receipt. The verifier reuses the message request ID and pumps again after reload and lease expiry. It checks SQLite for one message and one delivery, a single persisted attempt, an uncertain outcome, and no receipt, published reply, or processed timestamp. The driver counter checks entry to the dispatch boundary. The seeded recipient is fixture data. The driver exception models an unknown external outcome without calling an external service.

## Replay

A failure reports a stable invariant code, a one-based step number, and a JSON trace of the steps through the failure. Step zero indicates fixture setup. Copy only the JSON after `replay=` into `TK_D5_D_REPLAY`. The test reads that variable and runs an extra replay. This command shows the syntax with a valid one-step prefix.

```sh
TK_D5_D_REPLAY='{"version":1,"seed":0,"oracle":"normal","steps":["patch"]}' pnpm test src/utility/__tests__/d5-adversarial-verification-d.test.ts
```

Replay validates the trace version, seed, oracle, allowed operations, size, and order before creating a fixture. Version 1 accepts the seeded schedule or a prefix of it. Traces contain only a seed, oracle selector, and operation names. Failure reporting uses fixed codes and omits SQLite errors and fixture identifiers.

The negative test injects one extra dispatch observation into the oracle at the first delivery retry. It asserts that the same invariant fails at the same step on a fresh database, using only the reported prefix, then replays that prefix with the normal oracle. This verifies the failure and replay path. The injected observation provides no evidence of a production duplicate.

## Scope

The suite covers bounded, sequential interleavings with real SQLite writes and a clean store reopen. Task execution and team delivery are separate fixture flows. Task cancellation here is a state transition and a claim check. The suite does not verify external worker termination, process-kill crash windows, simultaneous writers, GUI or IPC behavior, or provider-side exactly-once effects. The result applies to the fixed seeds and invariants above.
