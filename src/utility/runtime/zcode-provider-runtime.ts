/**
 * ZCode CLI（cli_zcode）的进程级 Provider 运行时环境。
 *
 * 为什么存在：headless `zcode -p` 的模型选择走 Provider Registry（zcode.cjs
 * `resolveAppRuntimeConfig` → `resolveInitialRegistrySelection`）。默认模型来自
 * Personal Provider Config 的 `defaultModelSelection` 键；该文件路径由 ZCode 自己的
 * 环境变量指定，且 ZCode 要求 Built-in 与 Personal 两个路径必须成对出现
 * （`resolveNodeProviderRuntimePaths`：只给一个会直接报错）。
 *
 * 三个经 0.18.4 zcode.cjs 反查证实的事实（详见 docs/TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md）：
 * - CLI 参数里没有 --model；文件级项目配置（zcode.json / .zcode/config.json）的
 *   schema 也没有模型键——「工作区级模型选择」只对子代理 frontmatter 存在。
 * - ZCode 桌面版把这两个环境变量注入自己的子进程；独立启动的宿主（如 TK-Money 的
 *   Electron）没有，CLI 会在 `prepareCliProviderRuntimeEnv` 里按入口路径找内置
 *   Provider Config，找不到时直接启动失败（2026-12-19 真机实测复现）。
 * - `defaultModelSelection` 只在 Registry 视图里存在该 provider/model/reasoningLevel
 *   时生效（`resolveDefaultSelection` → `isValidSelection`）。桌面版的账号态由桌面
 *   宿主推送；独立 CLI 需要先 `zcode login bigmodel` 完成一次独立登录，账号
 *   provider 才会进入 Registry 视图。
 *
 * 本模块只读用户的 ZCode 数据（找 Built-in 路径、合并 Personal 配置），不写任何
 * `~/.zcode` 下的文件；TK-Money 自己的 Personal Provider Config 写在宿主数据目录。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** ZCode CLI 读取的 Built-in Provider Config 路径环境变量名（zcode.cjs `$Z`）。 */
export const ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = 'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE'
/** ZCode CLI 读取的 Personal Provider Config 路径环境变量名（zcode.cjs `hae`）。 */
export const ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE'

/** 驱动发给 ZCode 的默认模型选择：桌面版当前在用的账号模型与推理档位（2026-12-19 读取）。 */
export const DEFAULT_CLI_ZCODE_MODEL_SELECTION: ZcodeModelSelection = {
  providerId: 'account:bigmodel-individual-coding-plan',
  modelId: 'GLM-5.4',
  reasoningLevel: 'max'
}

/** 宿主可配置的模型选择（写入 ZCode Personal Provider Config 的 defaultModelSelection）。 */
export interface ZcodeModelSelection {
  providerId: string
  modelId: string
  reasoningLevel?: string
}

/** 把成员/绑定上的 modelOverride（modelId 或 providerId/modelId）与 effort 转成 ZCode 选择。 */
export function resolveZcodeModelSelection(
  base: ZcodeModelSelection,
  modelOverride?: string | null,
  effort?: string | null
): ZcodeModelSelection {
  const model = modelOverride?.trim() || ''
  const slash = model.lastIndexOf('/')
  const providerId = slash > 0 ? model.slice(0, slash) : base.providerId
  const modelId = model ? (slash > 0 ? model.slice(slash + 1) : model) : base.modelId
  const reasoningLevel = effort?.trim() || base.reasoningLevel
  return {
    providerId,
    modelId,
    ...(reasoningLevel ? { reasoningLevel } : {})
  }
}


/**
 * 应用入口可选的 ZCode 默认模型配置（未配置时仍用 DEFAULT_CLI_ZCODE_MODEL_SELECTION）：
 * - TK_MONEY_ZCODE_MODEL_SELECTION：JSON 对象 {providerId, modelId, reasoningLevel?} 或 "providerId/modelId"
 *   （按最后一个 / 切分，可选后缀 "#reasoningLevel"）；
 * - 或 TK_MONEY_ZCODE_PROVIDER_ID + TK_MONEY_ZCODE_MODEL_ID（可选 TK_MONEY_ZCODE_REASONING_LEVEL）。
 */
export function resolveZcodeModelSelectionFromEnv(env: NodeJS.ProcessEnv = process.env): ZcodeModelSelection | null {
  const raw = env.TK_MONEY_ZCODE_MODEL_SELECTION?.trim()
  if (raw) {
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>
        const providerId = typeof parsed.providerId === 'string' ? parsed.providerId.trim() : ''
        const modelId = typeof parsed.modelId === 'string' ? parsed.modelId.trim() : ''
        const reasoningLevel = typeof parsed.reasoningLevel === 'string' ? parsed.reasoningLevel.trim() : ''
        if (providerId && modelId) {
          return { providerId, modelId, ...(reasoningLevel ? { reasoningLevel } : {}) }
        }
      } catch {
        return null
      }
      return null
    }
    const hash = raw.lastIndexOf('#')
    const modelPart = hash > 0 ? raw.slice(0, hash) : raw
    const reasoningLevel = hash > 0 ? raw.slice(hash + 1).trim() : ''
    const slash = modelPart.lastIndexOf('/')
    if (slash > 0 && slash < modelPart.length - 1) {
      const providerId = modelPart.slice(0, slash).trim()
      const modelId = modelPart.slice(slash + 1).trim()
      if (providerId && modelId) {
        return { providerId, modelId, ...(reasoningLevel ? { reasoningLevel } : {}) }
      }
    }
    return null
  }
  const providerId = env.TK_MONEY_ZCODE_PROVIDER_ID?.trim() ?? ''
  const modelId = env.TK_MONEY_ZCODE_MODEL_ID?.trim() ?? ''
  const reasoningLevel = env.TK_MONEY_ZCODE_REASONING_LEVEL?.trim() ?? ''
  if (providerId && modelId) {
    return { providerId, modelId, ...(reasoningLevel ? { reasoningLevel } : {}) }
  }
  return null
}

export interface ZcodeProviderSpawnEnv {
  /** 传给子进程的额外环境变量（调用方与 process.env 合并后 spawn）。 */
  env: Record<string, string>
  /** 本次写出的 TK-Money Personal Provider Config 文件路径。 */
  personalProviderConfigPath: string
}

function newestZcodeBuiltinConfigUnder(dir: string): string | null {
  let newest: { path: string; mtimeMs: number; version: string } | null = null
  for (const platform of listDirNames(dir)) {
    const platformDir = join(dir, platform)
    for (const version of listDirNames(platformDir)) {
      const versionDir = join(platformDir, version)
      for (const endpoint of listDirNames(versionDir)) {
        const candidate = join(versionDir, endpoint, 'zcode-builtin.json')
        if (!existsSync(candidate)) continue
        const mtimeMs = statSync(candidate).mtimeMs
        if (!newest || mtimeMs > newest.mtimeMs ||
            (mtimeMs === newest.mtimeMs && version.localeCompare(newest.version, 'en', { numeric: true }) > 0)) {
          newest = { path: candidate, mtimeMs, version }
        }
      }
    }
  }
  return newest?.path ?? null
}

function listDirNames(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 解析 Built-in Provider Config 路径：
 * 1. 继承环境里已配置的值（桌面版子进程场景）原样沿用；
 * 2. 扫描 `~/.zcode/v2/runtime/provider/<platform>/<version>/endpoint-<hash>/zcode-builtin.json`
 *    取修改时间最新的一份（与桌面版 `resolveZCodeBuiltinCachePaths` 的落点一致）；
 * 3. 都没有返回 null——此时不给 ZCode 注入任何 Provider 环境变量，由 CLI 自己
 *    报出明确错误（成对注入只给一半反而会触发 ZCode 的「必须同时提供」错误）。
 */
export function resolveZcodeBuiltinProviderConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): string | null {
  const inherited = env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE]?.trim()
  if (inherited) return inherited
  const runtimeRoot = join(homeDir, '.zcode', 'v2', 'runtime', 'provider')
  if (!existsSync(runtimeRoot)) return null
  return newestZcodeBuiltinConfigUnder(runtimeRoot)
}

/**
 * 读取用户的 Personal Provider Config（只读，不修改）。优先继承环境里的路径，
 * 否则用 ZCode 的默认落点 `~/.zcode/v2/provider_config.json`。解析失败返回 null
 * （宿主按空配置合并，不阻塞会话）。
 */
export function readUserZcodePersonalProviderConfig(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): Record<string, unknown> | null {
  const explicit = env[ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]?.trim()
  const path = explicit || join(homeDir, '.zcode', 'v2', 'provider_config.json')
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** 组装 TK-Money Personal Provider Config 内容：保留用户规则键，defaultModelSelection 用宿主的。 */
export function buildZcodePersonalProviderConfigContent(
  selection: ZcodeModelSelection,
  userConfig: Record<string, unknown> | null
): string {
  const userSection =
    userConfig && userConfig.config && typeof userConfig.config === 'object' && !Array.isArray(userConfig.config)
      ? { ...(userConfig.config as Record<string, unknown>) }
      : {}
  delete userSection.defaultModelSelection
  const config = {
    providerConfigRules: { providerRules: [] },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    ...userSection,
    defaultModelSelection: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.reasoningLevel ? { options: { reasoningLevel: selection.reasoningLevel } } : {})
    }
  }
  return `${JSON.stringify({ schemaVersion: 1, config }, null, 2)}\n`
}

/** 写出 Provider Config 文件（0600；先写临时文件再改名，改名失败退直接写）。 */
export function writeZcodePersonalProviderConfigFile(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, content, { encoding: 'utf-8', mode: 0o600 })
  try {
    renameSync(tmpPath, targetPath)
  } catch {
    // Windows 上目标被占用时 rename 可能失败：退回直接写
    writeFileSync(targetPath, content, { encoding: 'utf-8', mode: 0o600 })
  }
}

/**
 * 为一次 zcode spawn 组装 Provider 运行时环境。规则（fail-open 到 CLI 自己的报错）：
 * - Built-in 路径解析不出来：返回 null，不注入任何变量（避免只注入一半触发 ZCode
 *   的成对校验错误），CLI 会报出「无法定位 CLI ZCode Built-in Provider Config」。
 * - 解析成功：写出 TK-Money 的 Personal Provider Config（0600，放在宿主自己的
 *   会话日志目录，不进 Agent 工作区），成对注入两个变量，覆盖继承值——保证
 *   TK-Money 驱动的会话用的是宿主配置的模型选择，而不是继承进来的用户全局选择。
 */
export function buildZcodeProviderSpawnEnv(
  hostStateDir: string,
  selection: ZcodeModelSelection,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir()
): ZcodeProviderSpawnEnv | null {
  const builtinPath = resolveZcodeBuiltinProviderConfigPath(env, homeDir)
  if (!builtinPath) return null
  const personalPath = join(hostStateDir, 'zcode-provider-config.json')
  writeZcodePersonalProviderConfigFile(
    personalPath,
    buildZcodePersonalProviderConfigContent(selection, readUserZcodePersonalProviderConfig(env, homeDir))
  )
  return {
    env: {
      [ZCODE_BUILTIN_PROVIDER_CONFIG_FILE]: builtinPath,
      [ZCODE_PERSONAL_PROVIDER_CONFIG_FILE]: personalPath
    },
    personalProviderConfigPath: personalPath
  }
}
