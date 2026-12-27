import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ENGINE_FAILURE_KINDS } from '@shared/engine-failure'
import { APP_LOCALES, CATALOGS } from './catalog'
import { enUSMessages } from './locales/en-US'
import { zhCNMessages } from './locales/zh-CN'
import {
  clearMissingCopyIds,
  formatLocaleCurrency,
  formatLocaleDateTime,
  formatLocaleNumber,
  getLocaleMissingCopyIds,
  getMissingCopyIds,
  translate
} from './translate'
import {
  LOCALE_STORAGE_KEY,
  resolveInitialLocale,
  saveLocalePreference,
  type StorageLike
} from './locale-settings'

const repoRoot = process.cwd()

afterEach(() => {
  clearMissingCopyIds()
})

describe('i18n catalog 与 translate (CP-0 / AC-10)', () => {
  it('zh-CN 与 en-US 键集合完全一致且所有值非空', () => {
    expect(APP_LOCALES).toEqual(['zh-CN', 'en-US'])
    const zhKeys = Object.keys(zhCNMessages).sort()
    const enKeys = Object.keys(enUSMessages).sort()
    expect(zhKeys).toEqual(enKeys)
    for (const key of zhKeys) {
      expect(zhCNMessages[key as keyof typeof zhCNMessages].trim()).not.toBe('')
      expect(enUSMessages[key as keyof typeof enUSMessages].trim()).not.toBe('')
    }
  })

  it('13 类失败的 title/summary/nextAction 全部在双语 catalog 中', () => {
    for (const kind of ENGINE_FAILURE_KINDS) {
      for (const part of ['title', 'summary', 'nextAction']) {
        const key = `chat.failure.${kind}.${part}`
        expect(zhCNMessages[key as keyof typeof zhCNMessages]).toBeTruthy()
        expect(enUSMessages[key as keyof typeof enUSMessages]).toBeTruthy()
      }
    }
  })

  it('en-US 文案除语言自名与“Language / 语言”外不含中文字符', () => {
    const allowed = new Set(['chat.language.zhCN', 'chat.settings.language'])
    for (const [key, value] of Object.entries(enUSMessages)) {
      if (allowed.has(key)) continue
      expect(value, key).not.toMatch(/[\u4e00-\u9fff]/)
    }
  })

  it('新增 ChatCopy 资源键在代码中引用的都真实存在（拼写错误变红）', () => {
    const sources = [
      'src/utility/chat/manager-turn-presentation.ts',
      'src/utility/chat/chat-message-projector.ts',
      'src/utility/chat/conversation-presentation-enrichment.ts',
      'src/shared/chat/engine-failure-copy.ts',
      'src/renderer/src/components/chat/ActivityGroupDisclosure.tsx',
      'src/renderer/src/components/chat/FailureNotice.tsx',
      'src/renderer/src/components/chat/DiagnosticDisclosure.tsx',
      'src/renderer/src/components/chat/WorkRoundGroupRow.tsx',
      'src/renderer/src/components/board/ProjectTeamChatPanel.tsx'
    ].map((rel) => readFileSync(join(repoRoot, rel), 'utf8')).join('\n')

    const literalKeys = new Set<string>()
    for (const match of sources.matchAll(/['"`](chat\.[a-zA-Z0-9_.]+)['"`]/g)) {
      literalKeys.add(match[1]!)
    }
    for (const key of literalKeys) {
      expect(zhCNMessages, key).toHaveProperty(key)
      expect(enUSMessages, key).toHaveProperty(key)
    }
  })

  it('插值只替换 {{name}} 参数并保留纯文本值，缺失参数不抛错', () => {
    const out = translate(
      { id: 'chat.delegation.summary', values: { target: '<img src=x onerror=1>' } },
      'en-US'
    )
    expect(out).toBe('Delegated to @<img src=x onerror=1>')
    const missingParam = translate(
      { id: 'chat.delegation.summary', values: { other: 1 } },
      'zh-CN'
    )
    expect(missingParam).toContain('{{target}}')
  })

  it('复数按 Intl.PluralRules 选择独立键，en-US 1 item / 2 items 区分', () => {
    const one = translate(
      { id: 'chat.activity.groupSummary', values: { topics: 'Invite', count: 1 } },
      'en-US',
      { pluralKey: 'count' }
    )
    const two = translate(
      { id: 'chat.activity.groupSummary', values: { topics: 'Invite', count: 2 } },
      'en-US',
      { pluralKey: 'count' }
    )
    expect(one).toBe('Activity · Invite · 1 item')
    expect(two).toBe('Activity · Invite · 2 items')
  })

  it('缺失当前 locale 键回退 en-US 并记录；两目录都缺失记入 getMissingCopyIds', () => {
    clearMissingCopyIds()
    // 临时构造一个只在 en-US 存在的键场景：从 catalog 拷贝后删除当前语言键不可行（只读引用），
    // 直接用一个 en-US 已定义但模拟未定义的测试通过临时删除测试键验证回退。
    const mutableZh = CATALOGS['zh-CN'] as Record<string, string>
    const saved = mutableZh['chat.filter.cards']!
    delete mutableZh['chat.filter.cards']
    try {
      expect(translate('chat.filter.cards', 'zh-CN')).toBe(enUSMessages['chat.filter.cards'])
      expect(getLocaleMissingCopyIds('zh-CN')).toContain('chat.filter.cards')
      expect(getMissingCopyIds()).toHaveLength(0)
    } finally {
      mutableZh['chat.filter.cards'] = saved
    }

    const totallyMissing = translate('chat.nonexistent.testKey', 'en-US')
    expect(totallyMissing).toBe('chat.nonexistent.testKey')
    expect(getMissingCopyIds()).toContain('chat.nonexistent.testKey')
    clearMissingCopyIds()
    expect(getMissingCopyIds()).toHaveLength(0)
    expect(getLocaleMissingCopyIds()).toHaveLength(0)
  })

  it('Intl 日期、数字、货币格式化按 locale 工作', () => {
    expect(formatLocaleNumber(12345.6, 'zh-CN')).toContain('12,345')
    expect(formatLocaleCurrency(12.5, 'USD', 'en-US')).toContain('$')
    expect(formatLocaleDateTime('2026-12-27T08:00:00.000Z', 'zh-CN', { timeZone: 'UTC' })).not.toBe('')
    expect(formatLocaleDateTime('invalid', 'zh-CN')).toBe('invalid')
  })

  it('初始 locale 显式设置优先，其次 navigator.language；持久化键为本地偏好', () => {
    const map = new Map<string, string>()
    const storage: StorageLike = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v) }
    }
    expect(resolveInitialLocale(storage, 'zh-CN')).toBe('zh-CN')
    expect(resolveInitialLocale(storage, 'zh-Hans-TW')).toBe('zh-CN')
    expect(resolveInitialLocale(storage, 'fr-FR')).toBe('en-US')
    expect(resolveInitialLocale(storage, 'en-GB')).toBe('en-US')

    saveLocalePreference('en-US', storage)
    expect(map.get(LOCALE_STORAGE_KEY)).toBe('en-US')
    expect(resolveInitialLocale(storage, 'zh-CN')).toBe('en-US')
  })

  it('catalog 无重复/英文混入中文句兜底：所有新增 utility ChatCopy id 不含中文', () => {
    const files = [
      'src/utility/chat/manager-turn-presentation.ts',
      'src/utility/chat/conversation-presentation-enrichment.ts',
      'src/shared/chat/engine-failure-copy.ts'
    ]
    for (const rel of files) {
      const src = readFileSync(join(repoRoot, rel), 'utf8')
      for (const match of src.matchAll(/id:\s*['"`]([^'"`]+)['"`]/g)) {
        expect(match[1]).not.toMatch(/[\u4e00-\u9fff]/)
      }
    }
  })
})
