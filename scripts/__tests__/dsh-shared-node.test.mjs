import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  PINS as WIN_PINS,
  verifyStagedRuntime
} from '../stage-dsh-runtime.mjs'
import { DARWIN_PINS, verifyDshRuntimeDarwin } from '../stage-dsh-runtime-darwin.mjs'
import {
  buildDshNodeBuildInfo as buildDarwinNodeInfo,
  parseArgs as parseDarwinArgs,
  resolveSharedNodeBinaryPath as resolveDarwinSharedNode
} from '../package-darwin.mjs'
import {
  buildDshNodeBuildInfo as buildWinNodeInfo,
  resolveSharedNodeBinaryPath as resolveWinSharedNode
} from '../package-windows.mjs'

const tempDirs = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function hashOf(file) {
  return createHash('sha256').update(requireFsRead(file)).digest('hex')
}
import { readFileSync } from 'node:fs'
function requireFsRead(file) {
  return readFileSync(file)
}

function createRuntimeFixture({ platform = 'darwin-x64', mode = 'shared', nodeBytes = 'fake-official-node-binary', legacyPrivateBytes = 'private-node-bytes' } = {}) {
  const base = makeTempDir('dsh-verify-test-')
  const runtimeDir = join(base, 'dsh-runtime')
  const entryRel = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
  mkdirSync(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
  writeFileSync(join(runtimeDir, ...entryRel.split('/')), 'console.log("entry-ok")\n')
  writeFileSync(
    join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.3.0-rc.3',
      license: 'MIT',
      engines: { node: '^24.22.3 || >=26.13.1' }
    })
  )
  writeFileSync(join(runtimeDir, 'THIRD_PARTY_NOTICES.md'), 'notices\n')

  const pins = platform === 'darwin-x64' ? DARWIN_PINS : WIN_PINS
  const sharedExeName = platform === 'darwin-x64' ? 'node' : 'node.exe'
  const sharedDir = join(base, 'node')
  const sharedExe = join(sharedDir, 'bin', sharedExeName)
  mkdirSync(join(sharedDir, 'bin'), { recursive: true })
  writeFileSync(sharedExe, nodeBytes)
  chmodSync(sharedExe, 0o755)

  let manifest
  let nodeExeSha256 = createHash('sha256').update(nodeBytes).digest('hex')
  if (mode === 'shared') {
    manifest = {
      schemaVersion: 1,
      package: pins.package,
      version: pins.version,
      node: pins.nodeVersion,
      platform,
      entry: entryRel,
      nodeSource: 'shared',
      nodeExecutable: 'shared'
    }
  } else {
    const privateName = platform === 'darwin-x64' ? 'node' : 'node.exe'
    writeFileSync(join(runtimeDir, privateName), legacyPrivateBytes)
    manifest = {
      schemaVersion: 1,
      package: pins.package,
      version: pins.version,
      node: pins.nodeVersion,
      platform,
      entry: entryRel,
      nodeExecutable: privateName
    }
    nodeExeSha256 = createHash('sha256').update(legacyPrivateBytes).digest('hex')
  }
  writeFileSync(join(runtimeDir, 'manifest.json'), JSON.stringify(manifest, null, 2))

  const provenance = {
    schemaVersion: 1,
    package: pins.package,
    version: pins.version,
    packageIntegrity: pins.packageIntegrity,
    nodeZipSha256: pins.nodeZipSha256,
    nodeExeSha256,
    entrySha256: hashOf(join(runtimeDir, ...entryRel.split('/')))
  }
  writeFileSync(join(runtimeDir, 'provenance.json'), JSON.stringify(provenance, null, 2))

  const testPins = { ...pins, nodeExeSha256: provenance.nodeExeSha256 }
  return { base, runtimeDir, sharedExe, manifest, provenance, testPins }
}

test('manifest shared contract validation via verifyStagedRuntime (darwin pins, custom hash pins)', () => {
  const f = createRuntimeFixture({ platform: 'darwin-x64', mode: 'shared' })
  const ok = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: f.sharedExe })
  assert.equal(ok.ok, true, ok.problems.join('; '))
  assert.equal(ok.nodeSource, 'shared')
  assert.equal(ok.nodeExecutablePath, resolve(f.sharedExe))

  // 通过环境变量 ADE_DSH_NODE_EXECUTABLE 注入也可
  const prev = process.env.ADE_DSH_NODE_EXECUTABLE
  process.env.ADE_DSH_NODE_EXECUTABLE = f.sharedExe
  try {
    const viaEnv = verifyDshRuntimeDarwin(f.runtimeDir, { pins: f.testPins })
    // verifyDshRuntimeDarwin 默认用 DARWIN_PINS（固定官方哈希），此假二进制哈希不同，应失败于固定哈希
    assert.equal(viaEnv.ok, false)
    assert.ok(viaEnv.problems.some((p) => p.includes('SHA256')))

    const viaEnvCustom = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins })
    assert.equal(viaEnvCustom.ok, true, viaEnvCustom.problems.join('; '))
  } finally {
    if (prev === undefined) delete process.env.ADE_DSH_NODE_EXECUTABLE
    else process.env.ADE_DSH_NODE_EXECUTABLE = prev
  }

  // verifyDshRuntimeDarwin 固定官方哈希拒绝假 node 哈希
  const fixedCheck = verifyDshRuntimeDarwin(f.runtimeDir, { sharedNodeExecutable: f.sharedExe })
  assert.equal(fixedCheck.ok, false)
  assert.ok(fixedCheck.problems.some((p) => p.includes('共享 Node 可执行文件 SHA256 与官方固定值不符')))
})

test('verifyDshRuntimeDarwin accepts real official Node 24.22.3 hash when present (read-only source)', (t) => {
  const repoNode = resolve(process.cwd(), 'resources/dsh-runtime/node')
  if (!existsSync(repoNode)) return t.skip('仓库暂存 Node 不存在，跳过固定官方哈希正向用例')
  const f = createRuntimeFixture({ platform: 'darwin-x64', mode: 'shared' })
  // 把 provenance 中 nodeExeSha256 改为官方固定值，与 verifyDshRuntimeDarwin 固定 pins 一致
  f.provenance.nodeExeSha256 = DARWIN_PINS.nodeExeSha256
  writeFileSync(join(f.runtimeDir, 'provenance.json'), JSON.stringify(f.provenance, null, 2))
  const res = verifyDshRuntimeDarwin(f.runtimeDir, { sharedNodeExecutable: repoNode })
  assert.equal(res.ok, true, res.problems.join('; '))
  assert.equal(res.nodeSource, 'shared')
})

test('shared verify failure modes: missing/relative/wrong-hash node and leftover private node in runtime', () => {
  const f = createRuntimeFixture()
  // 若宿主环境恰好设置了 ADE_DSH_NODE_EXECUTABLE，显式清除以测试缺失分支
  const prev = process.env.ADE_DSH_NODE_EXECUTABLE
  delete process.env.ADE_DSH_NODE_EXECUTABLE
  try {
    const noShared = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins })
    assert.equal(noShared.ok, false)
    assert.ok(noShared.problems.some((p) => p.includes('sharedNodeExecutable')))

    const rel = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: 'node/bin/node' })
    assert.equal(rel.ok, false)
    assert.ok(rel.problems.some((p) => p.includes('绝对路径')))

    const badFile = join(f.base, 'wrong-node')
    writeFileSync(badFile, 'tampered-node-bytes')
    const wrongHash = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: badFile })
    assert.equal(wrongHash.ok, false)
    assert.ok(wrongHash.problems.some((p) => p.includes('SHA256')))

    // shared manifest 下 runtime 内残留私有 node 文件必须失败
    writeFileSync(join(f.runtimeDir, 'node'), 'leftover-private-node')
    const leftover = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: f.sharedExe })
    assert.equal(leftover.ok, false)
    assert.ok(leftover.problems.some((p) => p.includes('私有 node')))

    // manifest nodeSource=shared 但 nodeExecutable 不是 'shared'
    writeFileSync(
      join(f.runtimeDir, 'manifest.json'),
      JSON.stringify({ ...f.manifest, nodeExecutable: 'node' })
    )
    const badManifest = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: f.sharedExe })
    assert.equal(badManifest.ok, false)
    assert.ok(badManifest.problems.some((p) => p.includes("nodeExecutable 必须为 'shared'")))
  } finally {
    if (prev !== undefined) process.env.ADE_DSH_NODE_EXECUTABLE = prev
  }
})

test('legacy private manifest without nodeSource remains backward compatible', () => {
  const f = createRuntimeFixture({ mode: 'private' })
  const res = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins })
  assert.equal(res.ok, true, res.problems.join('; '))
  assert.equal(res.nodeSource, 'private')
  assert.ok(res.nodeExecutablePath.endsWith(`${process.platform === 'darwin' ? '' : ''}node`))
})

test('Windows win32-x64 shared contract is verifiable cross-platform with fixed hash pins', () => {
  const f = createRuntimeFixture({ platform: 'win32-x64', mode: 'shared', nodeBytes: 'fake-win-node-exe-bytes' })
  const res = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, platform: 'win32-x64', sharedNodeExecutable: f.sharedExe })
  assert.equal(res.ok, true, res.problems.join('; '))
  assert.equal(res.manifest.platform, 'win32-x64')
  assert.equal(res.manifest.nodeExecutable, 'shared')
  assert.equal(res.nodeExecutablePath, f.sharedExe)

  const winInfo = buildWinNodeInfo({
    runtimeTarget: f.runtimeDir,
    manifest: f.manifest,
    sharedNodeTargetPath: f.sharedExe
  })
  assert.equal(winInfo.sharedNode.path, 'resources/node/bin/node.exe')
  assert.equal(winInfo.sharedNode.relativeToResources, 'node/bin/node.exe')
  assert.equal(winInfo.sharedNode.sha256, hashOf(f.sharedExe))
  assert.equal(winInfo.dshRuntimeNode.nodeSource, 'shared')
  assert.equal(winInfo.dshRuntimeNode.nodeExecutable, 'shared')

  assert.equal(resolveWinSharedNode({ sharedNodeDir: f.base }), join(resolve(f.base), 'bin', 'node.exe'))
})

test('package-darwin shared Node layout options and BUILD-INFO node hash never touch dsh-runtime/node', () => {
  const f = createRuntimeFixture({ platform: 'darwin-x64', mode: 'shared' })
  const opts = parseDarwinArgs(['--dsh-runtime', f.runtimeDir, '--shared-node-dir', join(f.base, 'node')])
  assert.equal(opts.sharedNodeDir, join(resolve(f.base), 'node'))
  assert.equal(resolveDarwinSharedNode(opts), join(f.base, 'node', 'bin', 'node'))

  const targetInApp = join(f.base, 'Contents', 'Resources', 'node', 'bin', 'node')
  mkdirSync(join(f.base, 'Contents', 'Resources', 'node', 'bin'), { recursive: true })
  writeFileSync(targetInApp, 'fake-official-node-binary')

  const info = buildDarwinNodeInfo({
    runtimeTarget: f.runtimeDir,
    manifest: f.manifest,
    sharedNodeTargetPath: targetInApp
  })
  assert.equal(info.sharedNode.path, 'Contents/Resources/node/bin/node')
  assert.equal(info.sharedNode.relativeToResources, 'node/bin/node')
  assert.equal(info.sharedNode.sha256, hashOf(targetInApp))
  assert.equal(info.dshRuntimeNode.nodeExeSha256, hashOf(targetInApp))
  assert.equal(info.dshRuntimeNode.sharedNodeSha256, hashOf(targetInApp))
  assert.equal(existsSync(join(f.runtimeDir, 'node')), false)

  // legacy private runtime 仍对 runtime 内私有 node 求哈希
  const legacy = createRuntimeFixture({ mode: 'private' })
  const legacyInfo = buildDarwinNodeInfo({
    runtimeTarget: legacy.runtimeDir,
    manifest: legacy.manifest,
    sharedNodeTargetPath: targetInApp
  })
  assert.equal(legacyInfo.sharedNode, null)
  assert.equal(legacyInfo.dshRuntimeNode.nodeSource, 'private')
  assert.equal(legacyInfo.dshRuntimeNode.nodeExeSha256, hashOf(join(legacy.runtimeDir, 'node')))
})

test('pruned runtime metadata updates preserve verifyStagedRuntime checks', async () => {
  const { pruneDshRuntime } = await import('../prune-dsh-runtime.mjs')
  const f = createRuntimeFixture({ platform: 'darwin-x64', mode: 'shared' })
  // 补齐 prune 需要的 lock 与 @deepseek-ai/dsh/package.json license/deps 信息（已有）
  writeFileSync(join(f.runtimeDir, 'package-lock.json'), JSON.stringify({ name: 'stage', lockfileVersion: 3, packages: { 'node_modules/@deepseek-ai/dsh': { version: '0.3.0-rc.3', license: 'MIT' } } }))
  mkdirSync(join(f.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
  writeFileSync(join(f.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js.map'), '{}')

  pruneDshRuntime({ runtimeDir: f.runtimeDir, level: 1, apply: true })
  assert.equal(existsSync(join(f.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js.map')), false)

  const after = verifyStagedRuntime(f.runtimeDir, { pins: f.testPins, sharedNodeExecutable: f.sharedExe })
  assert.equal(after.ok, true, after.problems.join('; '))
  const notices = String(readFileSync(join(f.runtimeDir, 'THIRD_PARTY_NOTICES.md'), 'utf8'))
  assert.ok(notices.includes('共享 Node'))
  assert.ok(isAbsolute(f.sharedExe))
})
