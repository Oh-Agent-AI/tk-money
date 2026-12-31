# R2.1 isolated Python CLI candidate

Base `77eb500` on `feat/pack-r21-20270101`. The previous R2 branch remains at the base. R2.1 adds the Docker adapter, its subprocess transport and fixed launcher, an injected-transport regression, and a real Docker test in the existing Pack workflow fixture. The utility runtime can receive the existing `packExecutionFor` provider from trusted host code. Desktop startup supplies no provider. The Pack manifest can select an exact registered runtime identity through the existing R2 approval and invocation gates.

## Isolation design

- The optional adapter accepts approved Linux x86-64 rootless Docker on a user-owned local Unix socket in a private runtime directory. It requires a pinned root-owned CLI, daemon ID and engine version, runc and containerd build IDs, and a local image referenced by immutable image ID. The operator controls the trusted daemon, runtime, kernel and reviewed image. Admission verifies rootless and built-in seccomp status, cgroup v2 with systemd and the required controller support, then checks image and actual container configuration before dispatch.
- The fixed entrypoint uses isolated CPython, a length-prefixed byte frame containing separately encoded source, stdin and argv, and a minimal environment. The container starts as UID/GID 65534 with networking disabled, a private PID and cgroup namespace, IPC isolation, a read-only root, a bounded tmpfs, all capabilities dropped, no new privileges and Docker logging disabled. A trusted PID 1 watchdog owns the wall deadline inside the container. The only other process is the guest. Docker caps memory, swap, CPU bandwidth and total PIDs. The launcher adds a hard CPU limit and a seccomp filter that blocks subprocesses, exec, sockets, guest signals to the watchdog, and IPC syscalls. The supported wall budget is 1–60 seconds. The output ceiling counts combined stdout and stderr while the CLI streams them. The transport keeps stdout within that ceiling and discards stderr content.
- A session uses a random name and matching ownership label. Cleanup inspects the full container ID and verifies the exact name and label before force removal by that ID. Run settlement requires confirmed removal. Ambiguous create, exit and teardown quarantine the adapter. Existing labeled containers block fresh dispatch after restart. An ambiguous create may leave a stopped container for operator investigation. The adapter does not remove containers from inventory results.
- Exact Pack approval, artifact staging, output schema and receipt checks remain with the R2 workflow host. The opt-in proof uses only synthetic data. No production Pack approval provider, deployment setting or CLI entry point for arbitrary guest programs was added.

## Real opt-in proof

Run this only on an approved dedicated Linux x86-64 machine with an already-running rootless Docker daemon and an already-local reviewed image. The image must have empty image environment and volume declarations, and contain `/usr/local/bin/python3` and `libseccomp.so.2`. Use independently approved values for the host CLI path (`/usr/bin/docker` or `/usr/local/bin/docker`), CLI SHA-256, daemon ID, Engine version, runc and containerd commit IDs, and full `sha256:…` image ID. The approved daemon must use the standard local rootless Unix endpoint. The runner performs read-only admission and creates only its own disposable containers.

```sh
OAW_R21_REAL_DOCKER=1 \
OAW_R21_DOCKER_CLI="$approved_cli" \
OAW_R21_CLI_SHA256="$approved_cli_sha256" \
OAW_R21_DAEMON_ID="$approved_daemon_id" \
OAW_R21_ENGINE_VERSION="$approved_engine_version" \
OAW_R21_RUNC_COMMIT="$approved_runc_commit" \
OAW_R21_CONTAINERD_COMMIT="$approved_containerd_commit" \
OAW_R21_IMAGE_ID="$approved_image_id" \
node scripts/run-tests.mjs src/utility/__tests__/pack-execution.test.ts -t 'REAL local rootless Docker'
```

The test requires a recorded receipt from the normal project Workflow host before it prints the run ID, runtime identity, receipt and evidence hashes. It probes literal argv and binary stdin, isolation from a synthetic host file and environment canary, denial of sockets, forks and IPC, read-only root, bounded tmpfs, observed cgroup limits, output overflow, memory pressure, cancellation and wall timeout. A passing run is required before enabling any production provider. Re-run against the exact approved configuration after changing the runtime.

## Evidence on this worktree

macOS x86-64 with Node 24.22.3 and existing workspace dependencies. Docker CLI and daemon were unavailable and macOS is outside this adapter's admission criteria. The real test was skipped. Injected-transport checks exercise the host control path and simulate Docker responses. They provide no evidence of effective Linux kernel isolation, compatibility with a particular Docker build, actual process teardown, or a real Docker-backed workflow receipt. The live source and publishing checks, full regression, Electron build and desktop interaction were skipped. R3 should wait for the real gate.

```sh
node scripts/run-tests.mjs src/utility/__tests__/{pack-docker-sandbox,pack-execution,pack-reviewer,project-pack-catalog,article-review-v2,article-review-segments,article-review-compact,article-step-encoding,publish-a1-article-review,publish-a2-external-effect,v15-03-workflow-kit-fixtures,v15-05d-kit-catalog,govuk-source-adapter,govuk-source-task}.test.ts
node_modules/.bin/tsc --noEmit -p tsconfig.node.json --tsBuildInfoFile /tmp/oaw-r21-node.tsbuildinfo
node_modules/.bin/tsc --noEmit -p tsconfig.web.json --tsBuildInfoFile /tmp/oaw-r21-web.tsbuildinfo
git diff --check
```

All 14 test files passed, with 188 passing tests and three skips (real Docker and two live source probes). Node and Web type checks passed. Worktree free space remained 1.5 GiB.
