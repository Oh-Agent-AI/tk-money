import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pruneDshRuntime, planDshRuntimePrune, LEVEL_2_WHITELIST } from '../prune-dsh-runtime.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const tempDirs = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-prune-test-'))
  tempDirs.push(dir)
  return dir
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2))
}

function writePkg(root, name, version, extraPkg = {}, files = {}) {
  const dir = join(root, 'node_modules', ...name.split('/'))
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeJson(join(dir, 'package.json'), {
    name,
    version,
    license: 'MIT',
    main: 'lib/index.js',
    exports: { '.': './lib/index.js' },
    ...extraPkg
  })
  if (!('lib/index.js' in files)) files['lib/index.js'] = 'export const ok = true\n'
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, ...rel.split('/'))
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

function createFixture({ withLock = true } = {}) {
  const base = makeTemp()
  const root = join(base, 'runtime-copy')
  mkdirSync(root, { recursive: true })
  writeJson(join(root, 'manifest.json'), {
    schemaVersion: 1,
    package: '@deepseek-ai/dsh',
    version: '0.3.0-rc.3',
    node: '24.22.3',
    platform: 'darwin-x64',
    entry: 'node_modules/@deepseek-ai/dsh/lib/bin.js',
    nodeSource: 'shared',
    nodeExecutable: 'shared'
  })
  writeJson(join(root, 'provenance.json'), {
    schemaVersion: 1,
    package: '@deepseek-ai/dsh',
    version: '0.3.0-rc.3',
    nodeSource: 'shared',
    nodeExeSha256: '796184b9a19ed300b1ba7cd0f7e49558fee9fc0f05080bb036025490a5a2edf3',
    dependencyCount: 999,
    missingLicenseCount: 0
  })
  writeFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), '# notices\n')

  const versions = {}
  const add = (name, extraPkg, files, version = '1.0.0') => {
    versions[name] = version
    return writePkg(root, name, version, extraPkg, files)
  }

  add('@deepseek-ai/dsh', { version: '0.3.0-rc.3', engines: { node: '^24.22.3 || >=26.13.1' } }, {
    'lib/bin.js': 'import "./boot.js"\nexport const main = true\n',
    'lib/boot.js': 'export const boot = 1\n',
    'lib/bin.js.map': '{"version":3}\n',
    'lib/types/bin.d.ts': 'export declare const main: boolean\n',
    'docs/guide.md': 'top level docs\n',
    'lib/docs/nested.md': 'nested docs must stay\n'
  }, '0.3.0-rc.3')

  add('@deepseek-ai/dsh-base', {
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    dependencies: { '@deepseek-ai/dsh-plugin-alpha': '1.0.0', '@modelcontextprotocol/client': '1.0.0' }
  }, {
    'cordis.patch.yml': '- id: alpha\n  name: "@deepseek-ai/dsh-plugin-alpha"\n',
    'lib/index.js': 'import "./uses-ui.js"\n/** comment mentions @modelcontextprotocol/server and @deepseek-ai/dsh-client-ui-comment-only */\nexport const base = 1\nconst catalog = ["@deepseek-ai/dsh-client-ui-comment-only"]\n',
    'lib/uses-ui.js': 'import "@deepseek-ai/dsh-client-ui-needed-by-core"\nexport const u = 1\n'
  })

  add('@deepseek-ai/dsh-plugin-alpha', { dependencies: {} }, {
    'lib/index.js': 'import { boot } from "@deepseek-ai/dsh-plugin-beta"\nexport const a = boot\n'
  })
  add('@deepseek-ai/dsh-plugin-beta', {}, { 'lib/index.js': 'export const boot = 42\n' })

  add('@deepseek-ai/dsh-acp-app', { dependencies: { '@deepseek-ai/dsh-experimental-dep-in-core': '1.0.0' } })
  add('@deepseek-ai/dsh-acp', {})
  add('@deepseek-ai/dsh-llm', {})
  add('@agentclientprotocol/sdk', {}, { 'lib/index.js': 'export const acp = 1\n' })
  add('zod', {}, { 'lib/index.js': 'export const z = 1\n' })

  add('@modelcontextprotocol/client', {}, {
    'lib/index.js': '/** JSDoc: @modelcontextprotocol/server in prose only */\nexport const client = 1\n'
  })
  add('@modelcontextprotocol/core', {})

  // 非保留的非白名单包：它的依赖不会阻止白名单包删除，但它自身也不被级联删除
  add('@deepseek-ai/dsh-cua-mcp', { dependencies: { '@modelcontextprotocol/server': '1.0.0' } }, {
    'lib/index.js': 'import "@modelcontextprotocol/server/stdio"\nexport const cua = 1\n'
  })

  // 白名单候选：无引用 -> 可删
  add('@deepseek-ai/dsh-client-ui-sidebar-documentpreview', {}, { 'lib/index.js': 'export const ui = 1\n', 'lib/index.js.map': '{}\n' })
  const binDir = join(root, 'node_modules', '.bin')
  mkdirSync(binDir, { recursive: true })
  symlinkSync('../@deepseek-ai/dsh-client-ui-sidebar-documentpreview/lib/index.js', join(binDir, 'cand-cli'))
  symlinkSync('../@deepseek-ai/dsh/lib/bin.js', join(binDir, 'dsh'))
  add('@deepseek-ai/dsh-experimental-unreferenced', {}, { 'lib/index.js': 'export const exp = 1\n' })
  add('@deepseek-ai/libreoffice-kit', {}, { 'lib/index.js': 'export const lo = 1\n' })
  add('@deepseek-ai/libreoffice-kit-darwin-x64', {}, { 'bin/soffice': 'binary-bytes\n' })
  add('sherpa-onnx-darwin-x64', {}, { 'sherpa-onnx.node': 'native-bytes\n' })
  add('@modelcontextprotocol/server', {}, { 'lib/index.js': 'export const server = 1\n' })
  add('@deepseek-ai/dsh-client-ui-comment-only', {}, { 'lib/index.js': 'export const c = 1\n' })

  // 白名单候选：有保留闭包引用或 lock 不符 -> 必须保留
  add('@deepseek-ai/dsh-client-ui-needed-by-core', {}, { 'lib/index.js': 'export const needed = 1\n' })
  add('@deepseek-ai/dsh-experimental-dep-in-core', {}, { 'lib/index.js': 'export const needed = 1\n' })
  add('@deepseek-ai/dsh-client-ui-lock-bad', {}, { 'lib/index.js': 'export const lock = 1\n' })

  add('node-pty', {}, {
    'prebuilds/darwin-x64/pty.node': 'darwin-pty\n',
    'prebuilds/win32-x64/pty.node': 'win-pty-payload-' + 'x'.repeat(1000)
  })

  if (withLock) {
    const lockPackages = { '': { name: 'fixture' } }
    for (const [name, version] of Object.entries(versions)) {
      lockPackages[`node_modules/${name}`] = {
        version: name === '@deepseek-ai/dsh-client-ui-lock-bad' ? '9.9.9' : version
      }
    }
    writeJson(join(root, 'package-lock.json'), { name: 'fixture', lockfileVersion: 3, packages: lockPackages })
  }
  return { base, root }
}

describe('prune-dsh-runtime conservative stage 1/2', () => {
  it('whitelist itself never matches core protected packages', () => {
    for (const rule of LEVEL_2_WHITELIST) {
      for (const core of ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp', '@deepseek-ai/dsh-acp-app', '@agentclientprotocol/sdk']) {
        assert.equal(rule.test(core), false)
      }
    }
  })

  it('default dry-run writes report without changing runtime files', () => {
    const { root } = createFixture()
    const mapFile = join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js.map')
    const candDir = join(root, 'node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview')
    const { report, reportPath } = pruneDshRuntime({ runtimeDir: root, level: 2 })

    assert.equal(report.mode, 'dry-run')
    assert.equal(report.sizes.projected, true)
    assert.equal(existsSync(mapFile), true, 'dry-run 不得删除 .map')
    assert.equal(existsSync(candDir), true, 'dry-run 不得删除候选包目录')
    assert.equal(existsSync(reportPath), true)
    assert.equal(reportPath, join(root, 'prune-report.json'))

    assert.ok(report.sizes.afterBytes < report.sizes.beforeBytes)
    assert.equal(report.sizes.afterBytes, report.sizes.beforeBytes - report.sizes.deletedItemsBytes)
    assert.equal(report.level2.keptCandidatePackageCount, 3)
    const keptNames = report.level2.keptPackages.map((k) => k.name).sort()
    assert.deepEqual(keptNames, [
      '@deepseek-ai/dsh-client-ui-lock-bad',
      '@deepseek-ai/dsh-client-ui-needed-by-core',
      '@deepseek-ai/dsh-experimental-dep-in-core'
    ])

    // dry-run 报告里的保留包清单与计划删除不重叠
    const retainedNames = new Set(report.retainedPackages.map((p) => p.name))
    assert.ok(retainedNames.has('@deepseek-ai/dsh-base'))
    assert.ok(retainedNames.has('@deepseek-ai/dsh-client-ui-needed-by-core'))
    assert.ok(!retainedNames.has('@deepseek-ai/libreoffice-kit'))
  })

  it('level 1 apply removes only low-risk file patterns and non-current node-pty prebuilds', () => {
    const { root } = createFixture()
    pruneDshRuntime({ runtimeDir: root, level: 1, apply: true, platform: 'darwin-x64' })

    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js.map')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/types/bin.d.ts')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/docs')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/docs/nested.md')), true)
    assert.equal(existsSync(join(root, 'node_modules/node-pty/prebuilds/win32-x64')), false)
    assert.equal(existsSync(join(root, 'node-pty')), false)
    assert.equal(existsSync(join(root, 'node_modules/node-pty/prebuilds/darwin-x64/pty.node')), true)

    // level 1 不删除任何白名单包
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/libreoffice-kit')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js')), true)
  })

  it('level 2 apply removes proven whitelist packages, keeps imported/declared/lock-mismatch ones and core, refreshes notices/provenance', () => {
    const { root } = createFixture()
    const { report } = pruneDshRuntime({ runtimeDir: root, level: 2, apply: true, platform: 'darwin-x64' })

    assert.equal(report.mode, 'apply')
    assert.equal(report.sizes.projected, false)

    // 应删除
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-client-ui-sidebar-documentpreview')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-client-ui-comment-only')), false, '仅注释/字符串目录出现的候选不阻断')
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-experimental-unreferenced')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/libreoffice-kit')), false)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/libreoffice-kit-darwin-x64')), false)
    assert.equal(existsSync(join(root, 'node_modules/sherpa-onnx-darwin-x64')), false)
    assert.equal(existsSync(join(root, 'node_modules/@modelcontextprotocol/server')), false)

    // 必须保留
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-client-ui-needed-by-core')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-experimental-dep-in-core')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-client-ui-lock-bad')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-base')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-acp')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-acp-app')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-llm')), true)
    assert.equal(existsSync(join(root, 'node_modules/@agentclientprotocol/sdk')), true)
    assert.equal(existsSync(join(root, 'node_modules/@modelcontextprotocol/client')), true)
    assert.equal(existsSync(join(root, 'node_modules/zod')), true)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh-cua-mcp')), true, '非白名单 CUA 包装包不泛删')

    // lock-bad 原因分类正确
    const keptByName = new Map(report.level2.keptPackages.map((k) => [k.name, k]))
    assert.deepEqual(report.cleanup.removedDanglingSymlinks.map((x) => x.path), ['node_modules/.bin/cand-cli'])
    assert.equal(existsSync(join(root, 'node_modules/.bin/cand-cli')), false)
    assert.equal(lstatSync(join(root, 'node_modules/.bin/dsh')).isSymbolicLink(), true)
    assert.ok(keptByName.get('@deepseek-ai/dsh-client-ui-needed-by-core').reasons.some((r) => r.startsWith('import:')))
    assert.ok(keptByName.get('@deepseek-ai/dsh-experimental-dep-in-core').reasons.some((r) => r.startsWith('dependency-declared:')))
    assert.ok(keptByName.get('@deepseek-ai/dsh-client-ui-lock-bad').reasons.some((r) => r.startsWith('lock-mismatch')))

    // 裁剪产物继续通过共享 verify（自定义 pins）
    return import('../stage-dsh-runtime.mjs').then(({ verifyStagedRuntime }) => {
      const prov = JSON.parse(readFileSync(join(root, 'provenance.json'), 'utf8'))
      const sharedNode = join(root, '..', 'fake-shared-node')
      writeFileSync(sharedNode, 'fake-shared-node')
      const realSha = createHash('sha256').update('fake-shared-node').digest('hex')
      writeJson(join(root, 'provenance.json'), {
        ...prov,
        packageIntegrity: 'sha512-test',
        nodeZipSha256: 'zip-sha-test',
        nodeExeSha256: realSha
      })
      const verify = verifyStagedRuntime(root, {
        pins: {
          package: '@deepseek-ai/dsh',
          version: '0.3.0-rc.3',
          license: 'MIT',
          enginesNode: '^24.22.3 || >=26.13.1',
          nodeVersion: '24.22.3',
          nodePlatform: 'darwin-x64',
          nodeZipSha256: 'zip-sha-test',
          packageIntegrity: 'sha512-test',
          nodeExeSha256: realSha
        },
        sharedNodeExecutable: sharedNode
      })
      assert.equal(verify.ok, true, verify.problems.join('; '))
      assert.ok(Array.isArray(JSON.parse(readFileSync(join(root, 'provenance.json'), 'utf8')).pruneHistory))
      assert.ok(JSON.parse(readFileSync(join(root, 'provenance.json'), 'utf8')).pruneHistory.length >= 1)

      const notices = readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')
      assert.ok(!notices.includes('@deepseek-ai/dsh-client-ui-sidebar-documentpreview'))
      assert.ok(notices.includes('@deepseek-ai/dsh-client-ui-needed-by-core'))
      assert.ok(notices.includes('共享 Node'))
    })
  })

  it('missing package-lock.json keeps all level-2 candidates but level-1 cleanup still applies', () => {
    const { root } = createFixture({ withLock: false })
    const { report } = pruneDshRuntime({ runtimeDir: root, level: 2, apply: true, platform: 'darwin-x64' })
    assert.ok(report.level2.removedPackageCount === 0)
    assert.ok(report.level2.keptCandidatePackageCount > 0)
    assert.ok(report.level2.keptPackages.every((k) => k.reasons.some((r) => r.startsWith('lock-unavailable'))))
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js.map')), false)
  })

  it('refuses to apply on symlink runtime or repository original runtime', () => {
    const { base, root } = createFixture()
    const link = join(base, 'linked-runtime')
    symlinkSync(root, link, 'dir')
    assert.throws(() => pruneDshRuntime({ runtimeDir: link, level: 1, apply: true }), /symlink/)
    assert.equal(existsSync(join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js.map')), true)

    const original = join(REPO_ROOT, 'resources', 'dsh-runtime')
    if (existsSync(original)) {
      assert.throws(() => pruneDshRuntime({ runtimeDir: original, level: 1, apply: true }), /原始/)
    }
  })

  it('planDshRuntimePrune is side-effect free', () => {
    const { root } = createFixture()
    const { removals } = planDshRuntimePrune({ runtimeDir: root, level: 1, platform: 'darwin-x64' })
    assert.ok(removals.length >= 4)
    for (const r of removals) assert.equal(existsSync(r.absPath), true)
    assert.equal(existsSync(join(root, 'prune-report.json')), false)
  })
})
