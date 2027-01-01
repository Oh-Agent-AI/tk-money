# R3.3 trusted-worker staging on the MiniPC

R3.2 base `084a16a7b124f0ac33f81205e72a0e47d1eb41db`. R3.3 supports one synthetic article Pack intent per provisioned state directory. The worker creates a fixture-only TK-Money database, registers two synthetic capture artifacts and an accepted fixture capture, and starts the existing Pack Kit using its confirmed plan and real Task. The R3.1 restricted text provider sends three ordinary bounded chat-completion requests to a canned responder on a worker-private HTTP-over-Unix socket. The existing checker tools run in the vetted Linux x64 rootless Docker sandbox. The run stops at the existing human review gate. The worker seals the candidate and underlying workflow receipt digests and retains the bytes privately. Cost usage is reported as unknown. No approval of the candidate, publish/sync, production task, external model, external source, TCP listener or network caller is needed.

Production handoff returns `unsupported` on the staging client. Electron and Manager continue to use the R3.2 utility boundary. There is no automatic transport from a desktop on another machine, WorkOrder import, desktop receipt import, production provenance verifier or production executor. This slice correlates the existing confirmed workflow intent on a real synthetic Task, including its fields and plan hash. It does not mint a new business Task or WorkOrder protocol.

## Build and install

Use the existing dependencies and reviewed Node 24.22.3. Bundle in the checkout. The resulting CJS program uses Node built-ins and needs no installed repository dependencies on the MiniPC.

```sh
node --version
scripts/build-r33-staging.mjs /tmp/oaw-r33-staging.cjs
node /tmp/oaw-r33-staging.cjs help
```

The administrator reviews and performs installation separately. The application does not create accounts, grant groups, enroll keys, start Docker, install services or modify existing projects. The commands below are a blueprint for an otherwise unused prefix and two dedicated accounts. Use an independent admin console and strong owner authentication. The desktop principal must not have sudo access to these identities, installed files or their state. Keep both identities out of the rootful Docker group. Only the worker is a supplementary member of `oaw-r33-exchange`. Only explicitly selected staging clients join `oaw-r33-intake`. Setgid directories give new sockets and transport files their groups. Check for permissive ACLs and group membership before startup.

```sh
# Administrator example. Allocate unused UIDs/GIDs and subuid/subgid ranges locally.
groupadd --system oaw-r33-exchange
groupadd --system oaw-r33-intake
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin oaw-r33-authority
useradd --system --user-group --no-create-home --shell /usr/sbin/nologin oaw-r33-worker
usermod -aG oaw-r33-exchange oaw-r33-worker

install -d -o root -g root -m 0755 /etc/oaw-r33 /opt/oaw-r33 /var/lib/oaw-r33
install -d -o oaw-r33-authority -g oaw-r33-authority -m 0700 /var/lib/oaw-r33/authority
install -d -o oaw-r33-worker -g oaw-r33-worker -m 0700 /var/lib/oaw-r33/worker
install -d -o oaw-r33-authority -g oaw-r33-exchange -m 2750 /var/lib/oaw-r33/exchange
install -d -o oaw-r33-worker -g oaw-r33-intake -m 2750 /var/lib/oaw-r33/ingress
install -o root -g root -m 0755 /tmp/oaw-r33-staging.cjs /opt/oaw-r33/staging.cjs
install -o root -g root -m 0755 scripts/run-r33-staging.sh /opt/oaw-r33/run
# Install a reviewed, exact Linux x64 Node executable at /opt/oaw-r33/node (root:root 0755).
# Install packs/article-production@3.0.0 below /opt/oaw-r33 (root:root dirs 0755, files 0644).
```

Provision keys only after approval, via the admin console, with an empty staging state. This example creates independent Ed25519 keys directly under the two service identities. Use noclobber and check every command. Public keys are pinned under the root-owned configuration. The worker's public key verifies proposal attestations and worker receipts. Neither private key goes through the proposal channel.

```sh
for principal in authority worker; do
  sudo -u "oaw-r33-$principal" /bin/sh -c '
    umask 077
    set -C
    /usr/bin/openssl genpkey -algorithm ED25519 > "$1/signing.pem"
  ' sh "/var/lib/oaw-r33/$principal" || break
  sudo -u "oaw-r33-$principal" /usr/bin/openssl pkey \
    -in "/var/lib/oaw-r33/$principal/signing.pem" -pubout > "/etc/oaw-r33/$principal.pub" || break
  chmod 0644 "/etc/oaw-r33/$principal.pub" || break
done
```

Create `/etc/oaw-r33/staging.json` as root:root mode `0644`. Supply exactly these fields. Replace all illustrative values with separately verified values from this installation. Leave the file absent until approved.

```json
{
  "mode": "synthetic-only-v1",
  "authorityUid": 991,
  "workerUid": 992,
  "exchangeGid": 993,
  "ingressGid": 994,
  "issuer": "minipc-staging-authority",
  "owner": "independent-staging-owner",
  "audience": "minipc-staging-worker",
  "epoch": 1,
  "docker": {
    "cli": "/usr/bin/docker",
    "cliSha256": "<exact sha256>",
    "daemonId": "<exact rootless daemon ID>",
    "engineVersion": "<exact engine version>",
    "runcCommit": "<exact runc commit ID>",
    "containerdCommit": "<exact containerd commit ID>",
    "image": "sha256:<already-local vetted Linux amd64 image ID>"
  }
}
```

Provision the dedicated worker's rootless Docker daemon separately using the reviewed R2.1/R3.1 procedure and exact local image. The required endpoint is `/run/user/<workerUid>/docker.sock` inside the worker's mode-0700 runtime directory. Preserve cgroup v2, systemd cgroup driver, seccomp, daemon/runtime pinning, and the existing isolated container policy. The code checks for access to the old rootful socket and uses the existing transport with a fixed CLI, explicit private socket, clean environment and pull disabled. Do not change the old daemon, socket permissions, containers or image inventory. Verify the system clock through the administrator's normal trusted time setup before the ceremony. The worker uses local clock checks and signed heartbeats with a 2.5-second freshness window.

Start two foreground processes in separate admin terminals for the approved staging window. An administrator using systemd may use transient units with `User=` set to the corresponding account, `UMask=0077` and `RestrictAddressFamilies=AF_UNIX` on the authority and worker Node services. Preserve the worker's access to its separately provisioned Docker socket.

```sh
sudo -u oaw-r33-authority /opt/oaw-r33/run authority
sudo -u oaw-r33-worker /opt/oaw-r33/run worker
```

The authority daemon publishes the signed grant and heartbeat to the exchange directory. Its Unix socket accepts only a bounded consume operation from the exchange group. It persists consumption before responding. The worker signs a proposal for the one local fixture. The intake socket accepts proposal retrieval, untrusted exact submission, and status by proposal digest. The clients have no authority socket membership.

## Owner ceremony and staging protocol

From an intake-group account on the MiniPC, retrieve and submit the fixture proposal. Keep it byte-for-byte for inspection. The client verifies the worker proposal signature and verifies any returned receipt chain.

```sh
/opt/oaw-r33/run proposal > proposal.r33
/opt/oaw-r33/run submit < proposal.r33
```

On the independent owner console, examine the complete verified proposal before typing the exact digest. Use a console-controlled copy of the attested file. Verify the audience and epoch, synthetic Task and capture artifacts, Pack and Kit and plan, route/runtime/destination, action and budget. The digest authorizes precisely the displayed immutable proposal. The admin invokes `approve` as the authority account for the authenticated owner. The grant is write-once, lasts four minutes, and stays on the authority-to-worker channel. The proposal signature alone confers zero dispatch authority.

```sh
/opt/oaw-r33/run inspect < proposal.r33
# Type the inspected proposalDigest as the argument after approve.
sudo -u oaw-r33-authority /opt/oaw-r33/run approve EXACT_DIGEST < proposal.r33
# From an authorized intake-group account:
/opt/oaw-r33/run status EXACT_DIGEST
# From the trusted console, to revoke:
sudo -u oaw-r33-authority /opt/oaw-r33/run revoke
```

Expect `awaiting_authority`, then a sealed `dispatching` entry and either `review_candidate` or `unknown`. The two sequence entries are returned together. Repeated identical requests return the same receipts. Any change to the proposal, wrong epoch, revoked/expired grant, stale heartbeat, or failed authority consumption check prevents new dispatch and candidate promotion. The worker rechecks before the workflow steps, container create/start, synthetic reply and final seal. A poll cancels the existing workflow when authority is lost in flight. Ambiguous or interrupted execution is retained as unknown; local cleanup does not prove a previous dispatch outcome. No approval, retry, resume, reconciliation mutation or publication operation is exposed through intake. Status and evidence remain scoped to the configured fixture.

Stop the foreground worker and authority with SIGTERM and inspect the dedicated daemon's inventory using the pinned setup. An unresolved Pack container blocks fresh tool dispatch under the existing sandbox. Preserve both identities' private stores and the exchange revocation marker. Authority consumption separately fences a restored worker journal. Restoring both stores from an older backup can defeat historical replay detection and is outside this staging design. Fence both services, reconcile the dedicated daemon, archive evidence, and provision a fresh epoch with fresh stores for another exercise. Do not delete a consumption or revocation record to enable a retry. This slice has no live key rotation or cross-host clock attestation.

## Verification

```sh
pnpm test --maxWorkers=1 src/utility/__tests__/trusted-worker-r33.test.ts src/utility/__tests__/pack-candidate-status.test.ts
OAW_R33_TEST_UNIX=1 pnpm test --maxWorkers=1 src/utility/__tests__/trusted-worker-r33.test.ts
pnpm run typecheck
```

The ordinary test uses an in-process HTTP wire and a local Python checker double for the staging graph, with no kernel isolation claim. The Unix opt-in checks the actual restricted provider over a temporary socket and still uses the checker double. Independent MiniPC acceptance needs the installed two-principal services, exact rootless pin and a fresh synthetic proposal. Verify that the intake account cannot read either signing key, access the exchange or reach Docker, that revocation blocks the next dispatch, and that restart preserves signed status without launching again. Only the installed service path uses the verified Docker transport. Record actual sandbox, runtime, socket and account evidence before any production design review.

## 2027-01-01 real MiniPC evidence and trust limit

The Windows desktop owner can select Ubuntu WSL root (actual UID0 check). The separate Linux identities therefore provide isolation against the ordinary non-root Linux client, not against the desktop's equivalent Windows host command authority. Do not use this host as an independent production signing authority. Staging services are transient AF_UNIX-only, with dedicated worker rootless daemon, distinct locked nologin users, private keys, and no startup/linger; original Discourse was verified unchanged. Actual A/B organizational membership handoff and cross-device desktop/WorkOrder receipt import are not implemented. No actual external model or publication was called.

- Epoch1 exact compiled bundle SHA256 29d97814fa66a0ff2b6208695d7dc925b2b276488099934523b59cd646a776d2 preceded the durable run_links enhancement. Actual private rootless worker reached review_candidate (run proj_76978cc31b59:article-production:e33223430352a6fc), five workflow receipts and two Ed25519 outer receipts, 3 synthetic Unix model requests, zero publication. Independent public-key verification, revoke, restart and idempotence passed; receipt SHA256 dfd9f80131244755a28102462a182035ee1e5a7f33debbf0dac1f2abcc9c8c9c.
- Epoch2 exact c6e603dad030592b9887af188cfccc1d44f3a8ad compiled SHA256 9870821df7b0de2a88c1ecc558bd63faa13d61b4c77c4b966f6091b20455b0d4, fresh independent keys/fixture/journal and preserved epoch1 state, passed 106 targeted tests (2 opt-in skipped) and Node/Web types on Linux. Actual approved workflow returned signed unknown, not candidate: run proj_51bb8dbb7217:article-production:6d1248d224fabea0 linked durably to fence1, item cancelled about 7.4s after start, no synthetic model session beyond source fixture, no output, no published effects. Cause not retained by prior catch. Revoke/restart/replay did not redispatch; verified unknown receipt SHA256 eaf303d4581bdf25a770ab61d6d0f822bd5bcac91da4ee46f8e9839f4c03c9db. Both epochs' states preserved and revoked, all test services/daemon stopped, no runtimes/container remaining.
- Follow-up adds a narrow first-failure private diagnostic with fixed allowlisted code, no raw error/secret/path/prompt/contents, preserving original unknown receipt and dispatch semantics. Independently demonstrated a concrete POSIX heartbeat race: open a linked lease inode, rename a replacement across its path, fstat old fd gives nlink0. This can falsely stop a legitimate operation, but **not proved to be the cause of epoch2**. Only the grant/lease snapshot reader now discards the replaced fd (including old bytes if replaced during read), immediately reopens the same pathname at most once, requires the new fd to pass link/owner/group/mode/type/size checks and immutable bytes, and still verifies signature, consumed grant digest, nonce/fence, clock/freshness after reads and revocation before/after. Multiple replacements, missing/symlink/hardlink/wrong owner/mode, stale/mismatched/forged/expired/revoked replacement all fail closed. No time/resource/expiry/nonce or reconciliation relaxation. Mac 68/68 actual POSIX tests and Unix synthetic fixture passed; no final follow-up rootless run done yet. New epoch requires separate coordination, never replay the consumed unknown grant.
