import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ChatMarkdown } from './ChatMarkdown'
import {
  normalizeChatMarkdownText,
  normalizeLegacyBullets,
  normalizeLegacyPipeTables
} from './chat-markdown'

function render(
  text: string,
  props: { streaming?: boolean; className?: string; testId?: string } = {}
): string {
  return renderToStaticMarkup(createElement(ChatMarkdown, { text, ...props }))
}

describe('ChatMarkdown 正文渲染', () => {
  it('粗体输出真实 strong，行内代码等宽，软换行输出 br', () => {
    const html = render('**加粗** 与 `code`\n第二行')
    expect(html).toContain('<strong')
    expect(html).toContain('font-semibold')
    expect(html).toContain('<code')
    expect(html).toContain('font-mono')
    expect(html).toContain('text-[11px]')
    expect(html).toContain('bg-surface')
    expect(html).toContain('<br')
    expect(html).toContain('第二行')
  })

  it('输出有序、无序与嵌套列表', () => {
    const html = render('- 一\n- 二\n  - 嵌套\n\n1. 甲\n2. 乙')
    expect(html).toContain('<ul')
    expect(html).toContain('<ol')
    expect(html).toContain('list-disc')
    expect(html).toContain('list-decimal')
    expect(html).toContain('嵌套')
    expect(html).toContain('甲')
  })

  it('GFM 表格落在横向滚动容器里，且不带 Streamdown 默认类', () => {
    const html = render('| 阶段 | 负责人 |\n| --- | --- |\n| 调研 | 小李 |')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('<table')
    expect(html).toContain('<thead')
    expect(html).toContain('<tbody')
    expect(html).toContain('<th')
    expect(html).toContain('<td')
    expect(html).not.toContain('bg-muted')
    expect(html).not.toContain('divide-border')
  })

  it('围栏代码块输出 pre+code，等宽可横向滚动，且无复制下载按钮与行号', () => {
    const html = render('```ts\nconst a = 1\n```')
    expect(html).toContain('<pre')
    expect(html).toContain('<code')
    expect(html).toContain('font-mono')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('const a = 1')
    expect(html).not.toContain('code-block')
    expect(html).not.toContain('code-block-copy-button')
    expect(html).not.toContain('code-block-download-button')
    expect(html).not.toContain('counter-increment')
    expect(html).not.toContain('content-visibility')
    // 围栏块不是行内代码，不应带行内代码的小字号底纹
    expect(html).not.toContain('text-[11px]')
  })

  it('只放行 http/https/mailto 产出真实链接，其它协议降级为纯文本', () => {
    const html = render(
      '[js](javascript:alert(1)) [data](data:text/html,x) [file](file:///c:/x) ' +
        '[ok](https://example.com) [mail](mailto:a@b.com)'
    )
    expect((html.match(/<a /g) ?? []).length).toBe(2)
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('data:text/html')
    expect(html).not.toContain('file:///')
    expect(html).not.toContain('[blocked]')
  })

  it('原始 HTML 一律转义，不产出 script 标签', () => {
    const html = render('<script>alert(1)</script>')
    expect(html).not.toContain('<script')
    expect(html).toContain('&lt;script&gt;')
  })

  it('不自动加载远程图片：产出 alt 文案链接而不是 img', () => {
    const html = render('![示意图](https://example.com/a.png)')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('rel="preload"')
    expect(html).toContain('示意图')
    expect(html).toContain('target="_blank"')
  })

  it('空文本与纯空白返回 null', () => {
    expect(render('')).toBe('')
    expect(render('   \n  ')).toBe('')
  })

  it('根元素带 chat-body 基础类、testid 与 streaming 标记', () => {
    const html = render('正文', { testId: 'md-1' })
    expect(html).toContain('chat-body')
    expect(html).toContain('break-words')
    expect(html).toContain('text-chat-foreground-strong')
    expect(html).toContain('data-testid="md-1"')
    expect(html).not.toContain('data-streaming')

    const withClass = render('正文', { className: 'text-xs text-fg-subtle' })
    expect(withClass).not.toContain('text-chat-foreground-strong')
    expect(withClass).toContain('text-fg-subtle')
  })

  it('同一文本两次渲染标记完全一致，streaming 只多一个属性', () => {
    const text = '# 标题\n\n正文 **加粗**\n\n| A | B |\n| --- | --- |\n| 1 | 2 |'
    const first = render(text)
    expect(render(text)).toBe(first)
    const streaming = render(text, { streaming: true })
    expect(streaming.replace(' data-streaming="true"', '')).toBe(first)
  })

  it('未闭合围栏不崩并渲染成代码块', () => {
    const html = render('```ts\nconst a = 1')
    expect(html).toContain('<pre')
    expect(html).toContain('<code')
    expect(html).toContain('const a = 1')
  })

  it('CJK 删除线与中文加粗正常', () => {
    const html = render('~~删除~~ 与 **中文加粗**')
    expect(html).toContain('<del')
    expect(html).toContain('删除')
    expect(html).toContain('<strong')
    expect(html).toContain('中文加粗')
  })

  it('任务列表复选框只读', () => {
    const html = render('- [ ] 待办\n- [x] 已办')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('disabled')
  })
})

describe('历史正文归一化', () => {
  it('旧回执措辞只在【管理动作回执】段落内改写', () => {
    const text =
      '【管理动作回执】\n' +
      '- action：applied（已生成计划预览 plan_123（消息 msg_456），等待 CEO 确认）\n' +
      '- 其他审批：等待 CEO 确认'
    const normalized = normalizeChatMarkdownText(text)
    expect(normalized).toContain('创建时等待 CEO 确认，当前状态请查看计划卡片')
    expect(normalized).toContain('其他审批：等待 CEO 确认')
    expect(
      normalizeChatMarkdownText('已生成计划预览 plan_123（消息 msg_456），等待 CEO 确认')
    ).not.toContain('创建时等待')
  })

  it('V1.5 新回执文本不被改写：自动确认文案原样，开关关闭的「创建时等待」不再二次改写（E6）', () => {
    const text =
      '【管理动作回执】\n' +
      '- plan-1：applied（计划已自动确认并开始执行：预览 plan_new（消息 msg_1），创建 2 个任务。CEO 可随时查看计划或在任务卡上取消）\n' +
      '- plan-2：applied（已生成计划预览 plan_old（消息 msg_2），创建时等待 CEO 确认，当前状态请查看计划卡片）\n' +
      '- plan-3：applied（计划未能自动确认（预览后项目的费用授权已被撤销…）：没有创建任务，也没有派工）'
    const normalized = normalizeChatMarkdownText(text)
    expect(normalized).toContain('计划已自动确认并开始执行：预览 plan_new（消息 msg_1），创建 2 个任务。CEO 可随时查看计划或在任务卡上取消')
    expect(normalized).toContain('已生成计划预览 plan_old（消息 msg_2），创建时等待 CEO 确认，当前状态请查看计划卡片')
    expect(normalized).toContain('计划未能自动确认（预览后项目的费用授权已被撤销…）')
  })

  it('行首「•」项目符号转成「- 」', () => {
    expect(normalizeLegacyBullets('• 第一项\n• 第二项')).toBe('- 第一项\n- 第二项')
    expect(normalizeLegacyBullets('```\n• 代码内\n```')).toBe('```\n• 代码内\n```')
  })

  it('旧管道表格补一行 GFM 分隔行，围栏代码块内部不改', () => {
    expect(normalizeLegacyPipeTables('| 阶段 | 负责人 |\n| 调研 | 小李 |')).toBe(
      '| 阶段 | 负责人 |\n| --- | --- |\n| 调研 | 小李 |'
    )
    expect(normalizeLegacyPipeTables('```\n| a | b |\n| c | d |\n```')).toBe(
      '```\n| a | b |\n| c | d |\n```'
    )
  })
})
