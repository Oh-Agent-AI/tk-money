import { createElement } from 'react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RuntimeModelListView } from '@shared/runtime-models'
import {
  catalogModelChoices,
  filterSessionModelChoices,
  resolveRuntimeModelChoices,
  sessionModelHintFromChoices,
  sessionModelLabelFromChoices
} from './runtime-model-choices'
import { SessionModelField } from './SessionModelField'

const probedView: RuntimeModelListView = {
  runtimeId: 'cli_dsh',
  source: 'probed',
  models: [
    { id: 'deepseek-account/measured-flash', label: '实测 Flash', description: '运行时返回' },
    { id: 'custom/only-in-runtime', label: '仅运行时' }
  ],
  error: null
}

const catalogView: RuntimeModelListView = {
  runtimeId: 'cli_dsh',
  source: 'catalog',
  models: [{ id: 'stale/from-host', label: '不应使用' }],
  error: null
}

function renderField(overrides: Partial<Parameters<typeof SessionModelField>[0]> = {}) {
  return renderToStaticMarkup(
    createElement(SessionModelField, {
      inputId: 'session-runtime-model',
      currentRuntimeId: 'cli_dsh' as const,
      modelDraft: '',
      choices: [],
      source: null,
      onModelDraftChange: () => undefined,
      onModelCommit: () => undefined,
      onPickSeedModel: () => undefined,
      ...overrides
    })
  )
}

describe('运行时模型列表解析（probed / catalog / error）', () => {
  it('未拿到视图时返回 null，不提前伪装成某种来源', () => {
    expect(resolveRuntimeModelChoices(null, 'cli_dsh')).toBeNull()
    expect(resolveRuntimeModelChoices(undefined, 'cli_dsh')).toBeNull()
  })

  it('source=probed 只使用运行时返回的列表，不混入静态目录', () => {
    const resolved = resolveRuntimeModelChoices(probedView, 'cli_dsh')
    expect(resolved).not.toBeNull()
    expect(resolved?.source).toBe('probed')
    expect(resolved?.models).toEqual(probedView.models)
    expect(resolved?.models.some((model) => model.id === 'deepseek-official/deepseek-flash')).toBe(false)
    expect(resolved?.error).toBeNull()
  })

  it('source=catalog 用静态目录兜底，忽略宿主返回的 models', () => {
    const resolved = resolveRuntimeModelChoices(catalogView, 'cli_dsh')
    expect(resolved?.source).toBe('catalog')
    expect(resolved?.models).toEqual(catalogModelChoices('cli_dsh'))
    expect(resolved?.models.some((model) => model.id === 'deepseek-official/deepseek-flash')).toBe(true)
    expect(resolved?.models.some((model) => model.id === 'stale/from-host')).toBe(false)
  })

  it('error 原样保留给界面提示，空白 error 视为无错误', () => {
    const failed = resolveRuntimeModelChoices(
      { ...catalogView, error: '  DSH session/new 超时  ' },
      'cli_dsh'
    )
    expect(failed?.error).toBe('DSH session/new 超时')
    expect(resolveRuntimeModelChoices({ ...probedView, error: '   ' }, 'cli_dsh')?.error).toBeNull()
  })

  it('模型显示名与搜索基于当前来源的列表；probed 下未知 id 原样显示', () => {
    const probed = resolveRuntimeModelChoices(probedView, 'cli_dsh')!
    expect(sessionModelLabelFromChoices('cli_dsh', 'custom/only-in-runtime', probed.models)).toBe('仅运行时')
    expect(sessionModelLabelFromChoices('cli_dsh', 'unknown/model', probed.models)).toBe('unknown/model')
    expect(sessionModelLabelFromChoices('cli_dsh', '', probed.models)).toBe('默认模型')
    expect(sessionModelLabelFromChoices('cli_zcode', null, [])).toBe('模型在 ZCode 内选')
    expect(filterSessionModelChoices(probed.models, '实测').map((m) => m.id)).toEqual([
      'deepseek-account/measured-flash'
    ])
    expect(sessionModelHintFromChoices('cli_dsh', probed)).toContain('运行时实测')
    expect(sessionModelHintFromChoices('cli_dsh', null)).toContain('正在读取')
    expect(sessionModelHintFromChoices('cli_dsh', resolveRuntimeModelChoices(catalogView, 'cli_dsh'))).toContain('默认模型')
  })
})

describe('模型栏组件按 source 分支与 error 提示', () => {
  it('probed：展开列表渲染运行时实测模型，不渲染静态目录项，并标注实测来源', () => {
    const resolved = resolveRuntimeModelChoices(probedView, 'cli_dsh')!
    const html = renderField({
      choices: resolved.models,
      source: resolved.source,
      error: resolved.error,
      hint: sessionModelHintFromChoices('cli_dsh', resolved),
      initialOpen: true
    })
    expect(html).toContain('data-model-source="probed"')
    expect(html).toContain('2 个实测可选')
    expect(html).toContain('实测 Flash')
    expect(html).toContain('deepseek-account/measured-flash')
    expect(html).toContain('仅运行时')
    expect(html).not.toContain('DeepSeek V4.1 Flash')
    expect(html).not.toContain('deepseek-official/deepseek-flash')
    expect(html).toContain('运行时实测')
    expect(html).toContain('role="combobox"')
  })

  it('catalog：使用静态目录兜底列表；error 非空时在模型栏附近给出可读提示', () => {
    const resolved = resolveRuntimeModelChoices(
      { ...catalogView, error: 'DSH session/new 超时' },
      'cli_dsh'
    )!
    const html = renderField({
      choices: resolved.models,
      source: resolved.source,
      error: resolved.error,
      initialOpen: true
    })
    expect(html).toContain('data-model-source="catalog"')
    expect(html).toContain('DeepSeek V4.1 Flash')
    expect(html).toContain('role="alert"')
    expect(html).toContain('data-testid="session-model-error"')
    expect(html).toContain('无法读取运行时模型列表：DSH session/new 超时')
    expect(html).toContain('静态目录兜底')
    expect(html).toContain('value=""')
  })

  it('loading：显示正在读取提示与空列表占位，不伪装成任一来源', () => {
    const html = renderField({ choices: [], source: null, loading: true, initialOpen: true })
    expect(html).toContain('data-model-source="loading"')
    expect(html).toContain('data-testid="session-model-loading"')
    expect(html).toContain('正在读取运行时模型列表')
  })
})

describe('SessionRuntimePicker 接入 listRuntimeModels（接线回归）', () => {
  const pickerSource = readFileSync(join(__dirname, 'SessionRuntimePicker.tsx'), 'utf8')
  const fieldSource = readFileSync(join(__dirname, 'SessionModelField.tsx'), 'utf8')

  it('调用宿主实测列表并按 source 解析，不再使用静态目录 AgentModelField', () => {
    expect(pickerSource).toContain('listRuntimeModels(runtimeId)')
    expect(pickerSource).toContain('resolveRuntimeModelChoices(modelView, runtimeId)')
    expect(pickerSource).toContain('<SessionModelField')
    expect(pickerSource).toContain('source={resolvedModels?.source ?? null}')
    expect(pickerSource).toContain('error={resolvedModels?.error ?? null}')
    expect(pickerSource).not.toContain('AgentModelField')
    expect(pickerSource).not.toContain('onModelChange(')
    expect(fieldSource).not.toContain('getAgentModelChoices')
  })
})
