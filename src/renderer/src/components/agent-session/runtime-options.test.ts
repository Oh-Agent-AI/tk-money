import { describe, expect, it } from 'vitest'
import { getAgentModelChoices } from '@shared/agent-model-catalog'
import {
  AGENT_SESSION_RUNTIME_OPTIONS,
  resolveSessionModel,
  sessionModelLabel,
  sessionRuntimeLabel
} from './runtime-options'

describe('session runtime options', () => {
  it('offers the engines that have a session driver, each with a label and a mode', () => {
    expect(AGENT_SESSION_RUNTIME_OPTIONS.map((option) => option.id)).toEqual([
      'cli_dsh',
      'cli_dsh_external',
      'cli_codex',
      'cli_zcode',
      'cli_mcode',
      'cli_agy',
      'cli_kimi'
    ])
    for (const option of AGENT_SESSION_RUNTIME_OPTIONS) {
      expect(option.label.trim()).not.toBe('')
      expect(option.mode.trim()).not.toBe('')
      expect(sessionRuntimeLabel(option.id)).toBe(option.label)
    }
    // 目录之外的引擎 id 原样显示，不吞掉
    expect(sessionRuntimeLabel('cli_gemini' as never)).toBe('cli_gemini')
  })

  it('names a model by its catalog label and falls back to the raw id', () => {
    expect(sessionModelLabel('cli_dsh', 'deepseek-account/deepseek-flash')).toBe('DeepSeek V4.1 Flash（账号）')
    expect(sessionModelLabel('cli_dsh', 'deepseek-official/deepseek-flash')).toBe('DeepSeek V4.1 Flash')
    expect(sessionModelLabel('cli_codex', 'some/custom-model')).toBe('some/custom-model')
    expect(sessionModelLabel('cli_codex', '  ')).toBe('默认模型')
    expect(sessionModelLabel('cli_zcode', null)).toBe('模型在 ZCode 内选')
  })

  it('uses each selected DSH default when the model is left empty', () => {
    // DSH 默认走 API Key 路由（deepseek-official），对应密钥设置里的 API Key 与 Base URL
    const dshDefault = getAgentModelChoices('cli_dsh').find((choice) => choice.isDefault)
    expect(dshDefault?.id).toBe('deepseek-official/deepseek-flash')
    expect(resolveSessionModel('cli_dsh', '')).toBeNull()
    expect(resolveSessionModel('cli_dsh', '   ')).toBeNull()
    expect(resolveSessionModel('cli_dsh', null)).toBeNull()
    expect(resolveSessionModel('cli_dsh_external', null)).toBeNull()
    // 手填的照原样传（压掉首尾空白）
    expect(resolveSessionModel('cli_dsh', ' deepseek-account/deepseek-v4-pro ')).toBe(
      'deepseek-account/deepseek-v4-pro'
    )
    // 目录里没有默认项的引擎：交给 CLI 自己的默认模型
    expect(resolveSessionModel('cli_codex', '')).toBeNull()
    expect(resolveSessionModel('cli_mcode', '')).toBeNull()
    // ZCode headless 不接受模型参数，填了也不传
    expect(resolveSessionModel('cli_zcode', 'any-model')).toBeNull()
  })

  it('treats the kimi/agy default sentinel as empty rather than a model flag value', () => {
    expect(resolveSessionModel('cli_kimi', 'default')).toBeNull()
    expect(resolveSessionModel('cli_agy', 'default')).toBeNull()
    expect(resolveSessionModel('cli_kimi', '')).toBeNull()
    expect(resolveSessionModel('cli_agy', '  default  ')).toBeNull()
    expect(resolveSessionModel('cli_kimi', 'kimi-code/k3')).toBe('kimi-code/k3')
    expect(resolveSessionModel('cli_kimi', 'kimi-code/kimi-for-coding')).toBe(
      'kimi-code/kimi-for-coding'
    )
  })
})
