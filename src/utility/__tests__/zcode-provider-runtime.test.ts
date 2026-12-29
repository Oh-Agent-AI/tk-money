/**
 * zcode-provider-runtime 单测（全部用临时目录的假 home，不碰真实 ~/.zcode）。
 *
 * 覆盖 ZCode 模型选择机制的宿主侧三件事：
 * - Built-in Provider Config 路径解析（继承环境优先 / 扫描最新 / 缺失返回 null）；
 * - TK-Money Personal Provider Config 内容（保留用户规则键、覆盖 defaultModelSelection）；
 * - 成对注入规则（Built-in 解析不出来时不注入任何变量，避免 ZCode 的成对校验报错）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildZcodePersonalProviderConfigContent,
  buildZcodeProviderSpawnEnv,
  DEFAULT_CLI_ZCODE_MODEL_SELECTION,
  readUserZcodePersonalProviderConfig,
  resolveZcodeBuiltinProviderConfigPath,
  resolveZcodeModelSelectionFromEnv,
  writeZcodePersonalProviderConfigFile,
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
  ZCODE_PERSONAL_PROVIDER_CONFIG_FILE
} from '../runtime/zcode-provider-runtime'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeHome(builtinPath: string | null): string {
  const home = tempDir('zcode-provider-home-')
  if (builtinPath) {
    const dir = join(home, '.zcode', 'v2', 'runtime', 'provider', 'darwin-x86_64', '4.2.1', 'endpoint-abc')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'zcode-builtin.json'), '{"schemaVersion":1}', 'utf-8')
  }
  return home
}

describe('resolveZcodeBuiltinProviderConfigPath', () => {
  it('继承环境里的显式路径优先，不扫描', () => {
    const home = makeFakeHome(null)
    const inherited = join(home, 'inherited-builtin.json')
    const resolved = resolveZcodeBuiltinProviderConfigPath(
      { [ZCODE_BUILTIN_PROVIDER_CONFIG_FILE]: inherited },
      home
    )
    expect(resolved).toBe(inherited)
  })

  it('环境为空时扫描 home 下最新的 zcode-builtin.json', () => {
    const home = tempDir('zcode-provider-home-')
    const olderDir = join(home, '.zcode', 'v2', 'runtime', 'provider', 'darwin-x86_64', '4.2.0', 'endpoint-old')
    const newerDir = join(home, '.zcode', 'v2', 'runtime', 'provider', 'darwin-x86_64', '4.2.1', 'endpoint-new')
    mkdirSync(olderDir, { recursive: true })
    mkdirSync(newerDir, { recursive: true })
    writeFileSync(join(olderDir, 'zcode-builtin.json'), '{}', 'utf-8')
    // 保证 mtime 严格更晚
    const newer = join(newerDir, 'zcode-builtin.json')
    writeFileSync(newer, '{}', 'utf-8')
    const t = new Date(Date.now() + 60_000)
    utimesSync(newer, t, t)

    expect(resolveZcodeBuiltinProviderConfigPath({}, home)).toBe(newer)
    utimesSync(join(olderDir, 'zcode-builtin.json'), t, t)
    expect(resolveZcodeBuiltinProviderConfigPath({}, home)).toBe(newer)
  })

  it('home 下没有任何 Provider 运行时目录时返回 null', () => {
    const home = makeFakeHome(null)
    expect(resolveZcodeBuiltinProviderConfigPath({}, home)).toBeNull()
  })
})

describe('buildZcodePersonalProviderConfigContent', () => {
  it('保留用户规则键并覆盖 defaultModelSelection（含推理档位）', () => {
    const userConfig = {
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [{ providerId: 'custom' }] },
        modelConfigRules: { providerModelRules: [{ modelId: 'x' }] },
        defaultModelSelection: { providerId: 'old', modelId: 'old-model' }
      }
    }
    const content = JSON.parse(
      buildZcodePersonalProviderConfigContent(DEFAULT_CLI_ZCODE_MODEL_SELECTION, userConfig)
    )
    expect(content.schemaVersion).toBe(1)
    expect(content.config.providerConfigRules.providerRules).toEqual([{ providerId: 'custom' }])
    expect(content.config.modelConfigRules.providerModelRules).toEqual([{ modelId: 'x' }])
    expect(content.config.defaultModelSelection).toEqual({
      providerId: 'account:bigmodel-individual-coding-plan',
      modelId: 'GLM-5.4',
      options: { reasoningLevel: 'max' }
    })
  })

  it('用户配置读不到时用最小骨架', () => {
    const content = JSON.parse(
      buildZcodePersonalProviderConfigContent(
        { providerId: 'p', modelId: 'm' },
        null
      )
    )
    expect(content.config.defaultModelSelection).toEqual({ providerId: 'p', modelId: 'm' })
    expect(content.config.providerConfigRules).toEqual({ providerRules: [] })
  })
})

describe('buildZcodeProviderSpawnEnv', () => {
  it('Built-in 路径解析成功时成对注入两个变量并写出 0600 的 Provider Config', () => {
    const home = makeFakeHome('/builtin/nonexistent-but-present.json')
    const stateDir = tempDir('zcode-provider-state-')
    const built = buildZcodeProviderSpawnEnv(stateDir, DEFAULT_CLI_ZCODE_MODEL_SELECTION, {}, home)
    expect(built).not.toBeNull()
    const env = built!.env
    expect(env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE]).toBe(
      join(home, '.zcode', 'v2', 'runtime', 'provider', 'darwin-x86_64', '4.2.1', 'endpoint-abc', 'zcode-builtin.json')
    )
    const personalPath = env[ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]!
    expect(personalPath).toBe(join(stateDir, 'zcode-provider-config.json'))
    expect(existsSync(personalPath)).toBe(true)
    // 0600：owner 之外不可读写。写入带 mode: 0o600（zcode-provider-runtime.ts）；
    // Windows 不实现 POSIX 权限位，Node 对文件恒报 0o666，权限只在 POSIX 上断言
    if (process.platform !== 'win32') {
      const mode = statSync(personalPath).mode & 0o777
      expect(mode).toBe(0o600)
    }
    const parsed = JSON.parse(readFileSync(personalPath, 'utf-8'))
    expect(parsed.config.defaultModelSelection.modelId).toBe('GLM-5.4')
    expect(built!.personalProviderConfigPath).toBe(personalPath)
  })

  it('合并的是用户 Personal Provider Config 的内容（env 指向的文件）', () => {
    const home = makeFakeHome('/builtin/x.json')
    const userFile = join(tempDir('zcode-provider-user-'), 'provider_config.json')
    writeFileSync(
      userFile,
      JSON.stringify({
        schemaVersion: 1,
        config: { providerConfigRules: { providerRules: [{ providerId: 'user-rule' }] } }
      }),
      'utf-8'
    )
    const stateDir = tempDir('zcode-provider-state-')
    const built = buildZcodeProviderSpawnEnv(
      stateDir,
      DEFAULT_CLI_ZCODE_MODEL_SELECTION,
      { [ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]: userFile },
      home
    )
    expect(built).not.toBeNull()
    const parsed = JSON.parse(readFileSync(built!.personalProviderConfigPath, 'utf-8'))
    expect(parsed.config.providerConfigRules.providerRules).toEqual([{ providerId: 'user-rule' }])
    expect(readUserZcodePersonalProviderConfig({ [ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]: userFile }, home)).not.toBeNull()
  })

  it('Built-in 路径解析不出来时返回 null，不注入任何变量也不写文件', () => {
    const home = makeFakeHome(null)
    const stateDir = tempDir('zcode-provider-state-')
    const built = buildZcodeProviderSpawnEnv(stateDir, DEFAULT_CLI_ZCODE_MODEL_SELECTION, {}, home)
    expect(built).toBeNull()
    expect(existsSync(join(stateDir, 'zcode-provider-config.json'))).toBe(false)
  })
})

describe('writeZcodePersonalProviderConfigFile', () => {
  it('写出的文件内容一致且没有留下临时文件', () => {
    const dir = tempDir('zcode-provider-write-')
    const target = join(dir, 'nested', 'provider_config.json')
    writeZcodePersonalProviderConfigFile(target, '{"schemaVersion":1}\n')
    expect(readFileSync(target, 'utf-8')).toBe('{"schemaVersion":1}\n')
    const siblings = readdirSync(join(dir, 'nested'))
    expect(siblings.filter((name) => name.endsWith('.tmp'))).toEqual([])
  })
})

describe('resolveZcodeModelSelectionFromEnv', () => {
  it('parses JSON, provider/model string with optional reasoning suffix, and paired env vars', () => {
    expect(resolveZcodeModelSelectionFromEnv({})).toBeNull()
    expect(resolveZcodeModelSelectionFromEnv({
      TK_MONEY_ZCODE_MODEL_SELECTION: JSON.stringify({ providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' })
    })).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash', reasoningLevel: 'max' })
    expect(resolveZcodeModelSelectionFromEnv({
      TK_MONEY_ZCODE_MODEL_SELECTION: 'account:bigmodel/GLM-5.4#high'
    })).toEqual({ providerId: 'account:bigmodel', modelId: 'GLM-5.4', reasoningLevel: 'high' })
    expect(resolveZcodeModelSelectionFromEnv({
      TK_MONEY_ZCODE_MODEL_SELECTION: 'not-a-provider-model'
    })).toBeNull()
    expect(resolveZcodeModelSelectionFromEnv({
      TK_MONEY_ZCODE_PROVIDER_ID: 'deepseek',
      TK_MONEY_ZCODE_MODEL_ID: 'deepseek-v4-pro',
      TK_MONEY_ZCODE_REASONING_LEVEL: 'low'
    })).toEqual({ providerId: 'deepseek', modelId: 'deepseek-v4-pro', reasoningLevel: 'low' })
    expect(resolveZcodeModelSelectionFromEnv({
      TK_MONEY_ZCODE_PROVIDER_ID: 'deepseek'
    })).toBeNull()
  })
})
