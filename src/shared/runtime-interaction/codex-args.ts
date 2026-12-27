/**
 * Codex 一次性车道隔离参数族（纯数据与纯函数，供 RuntimeInteractionSpec 与
 * cli-runner 的宿主隔离探测共用；进程探测逻辑仍在 utility 侧 cli-runner.ts）。
 */
export const CODEX_HOST_TOOLS_DISABLED_FEATURES = [
  'shell_tool',
  'unified_exec',
  'unified_exec_tty',
  'apps',
  'plugins',
  'hooks',
  'multi_agent',
  'multi_agent_v2',
  'browser_use',
  'in_app_browser',
  'image_generation',
  'view_image',
  'computer_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'code_mode_host',
  'code_mode_host_output_truncation',
  'code_mode_interrupt',
  'incremental_tools',
  'incremental_tools_legacy',
  'incremental_tools_legacy_gcp',
  'tool_suggest',
  'skill_catalog_deltas',
  'js_repl',
  'js_repl_tools_only'
] as const

export const CODEX_HOST_TOOL_CONFIG_ARGS = [
  '-c', 'web_search="disabled"',
  '-c', 'approval_policy="never"',
  '-c', 'mcp_servers={}'
] as const

// Codex 0.180 移除旧 GCP 开关。只有隔离探测明确拒绝该开关且复测通过，才采用兼容参数。
export function codexFeatureArgs(omitRemovedFlag = false): string[] {
  return CODEX_HOST_TOOLS_DISABLED_FEATURES
    .filter(feature => !omitRemovedFlag || feature !== 'incremental_tools_legacy_gcp')
    .flatMap(feature => ['--disable', feature])
}

export function codexHostExecArgs(omitRemovedFlag = false): string[] {
  return [
    '--ignore-user-config',
    '--ignore-rules',
    '--ephemeral',
    ...codexFeatureArgs(omitRemovedFlag),
    ...CODEX_HOST_TOOL_CONFIG_ARGS
  ]
}

export const CODEX_HOST_TOOL_EXEC_ARGS: readonly string[] = codexHostExecArgs()

export const CODEX_HOST_TOOL_PROBE_ARGS: readonly string[] = [
  ...codexFeatureArgs(),
  ...CODEX_HOST_TOOL_CONFIG_ARGS
]

/** 普通一次性 codex exec 的临时线程参数（不含 --ignore-user-config / --ignore-rules） */
export const CODEX_ONE_SHOT_EPHEMERAL_ARGS: readonly string[] = ['--ephemeral']
