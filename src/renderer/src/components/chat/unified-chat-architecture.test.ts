import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { blockMeta } from '@shared/chat/presentation'
import { PROJECT_BOARD_TABS } from '../../lib/workspace-views'

function walkFiles(dir: string, accept: (name: string) => boolean): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, accept))
    else if (accept(entry.name)) out.push(full)
  }
  return out
}

const relPath = (p: string): string => p.slice(repoRoot.length + 1).split('\\').join('/')

const repoRoot = resolve(__dirname, '../../../../..')
const readSrc = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8')

const ENTRY_FILES = [
  'src/renderer/src/components/board/ProjectTeamChatPanel.tsx',
  'src/renderer/src/components/chat/ChatStream.tsx',
  'src/renderer/src/components/agent-session/AgentSessionPanel.tsx',
  'src/renderer/src/components/task-card/TaskDiscussionPanel.tsx'
]

const SHARED_SURFACE_ENTRIES = [
  'src/renderer/src/components/board/ProjectTeamChatPanel.tsx',
  'src/renderer/src/components/agent-session/AgentSessionPanel.tsx'
]

const DIRECT_ASSEMBLER_ENTRIES = [
  'src/renderer/src/components/chat/ChatStream.tsx',
  'src/renderer/src/components/task-card/TaskDiscussionPanel.tsx'
]

describe('Batch4B 统一聊天架构防退化门禁', () => {
  it('唯一聊天输入舱与唯一用户气泡：四个入口无平行 textarea / bg-user-bubble', () => {
    for (const file of ENTRY_FILES) {
      const text = readSrc(file)
      expect(text, file).not.toContain('<textarea')
      expect(text, file).not.toContain('bg-user-bubble')
      expect(text, file).not.toContain('TeamMessageRow')
      expect(text, file).not.toContain('TimelineRow')
      expect(text, file).not.toContain('ChatMessageItem')
    }
    for (const file of SHARED_SURFACE_ENTRIES) {
      const text = readSrc(file)
      expect(text, file).toContain('ConversationSurface')
    }
    for (const file of DIRECT_ASSEMBLER_ENTRIES) {
      const text = readSrc(file)
      expect(text, file).toContain('ConversationComposer')
      expect(text, file).toContain('Transcript')
    }
    const surface = readSrc('src/renderer/src/components/chat/ConversationSurface.tsx')
    expect(surface).toContain('ConversationComposer')
    expect(surface).toContain('Transcript')
    expect(surface).toContain('ConversationStatusStrip')
    expect(surface).toContain('ConversationErrorBoundary')

    const bubbleDir = join(repoRoot, 'src/renderer/src/components')
    const offenders: string[] = []
    const scan = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === 'member' || entry.name === 'right-panel') continue
          scan(full)
        } else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) {
          if (!entry.name.endsWith('.test.ts') && readFileSync(full, 'utf8').includes('bg-user-bubble')) {
            offenders.push(full)
          }
        }
      }
    }
    scan(bubbleDir)
    expect(offenders.map(relPath)).toEqual([
      'src/renderer/src/components/chat/UserMessageBubble.tsx'
    ])
  })

  it('MessageBlockRenderer 对全部 ChatBlock kind 有 case 分支并以 assertNever 收口', () => {
    const source = readSrc('src/renderer/src/components/chat/MessageBlockRenderer.tsx')
    for (const kind of Object.keys(blockMeta)) {
      expect(source).toContain(`case '${kind}':`)
    }
    expect(source).toContain('assertNever(block)')
    expect(readSrc('src/shared/chat/presentation.ts')).toContain('assertNever(block)')
  })

  it('四入口与共享组件不反向导入 utility 或 DB；群转私聊 pointer 路径不拼接正文', () => {
    const files = [
      ...ENTRY_FILES,
      ...ENTRY_FILES.map((f) => f.replace(/\.tsx$/, '.test.ts')).filter((f) => {
        try {
          readSrc(f)
          return true
        } catch {
          return false
        }
      }),
      'src/renderer/src/components/chat/MessageBlockRenderer.tsx',
      'src/renderer/src/components/chat/MessageRow.tsx',
      'src/renderer/src/components/chat/Transcript.tsx',
      'src/renderer/src/components/chat/ConversationSurface.tsx',
      'src/renderer/src/components/chat/useConversationTranscript.ts',
      'src/renderer/src/components/chat/conversation-transcript-controller.ts',
      'src/renderer/src/store/conversation-quote.ts'
    ]
    for (const file of files) {
      const source = readSrc(file)
      expect(source, file).not.toMatch(/from ['"][^'"]*utility\/(db|chat|agent-session)/)
    }
    const quoteSource = readSrc('src/renderer/src/store/conversation-quote.ts')
    expect(quoteSource).toContain("sourceKind: 'team_message'")
    expect(quoteSource).toContain('messageId: message.source.id')
  })

  it('conversation.read IPC 在 shared/preload/main/utility 四层链路完整登记', () => {
    expect(readSrc('src/shared/ipc.ts')).toContain("CONVERSATION_READ: 'ade:conversation:read'")
    expect(readSrc('src/preload/index.ts')).toContain('IPC_CHANNELS.CONVERSATION_READ')
    expect(readSrc('src/main/index.ts')).toContain('IPC_CHANNELS.CONVERSATION_READ')
    expect(readSrc('src/utility/index.ts')).toContain('case IPC_CHANNELS.CONVERSATION_READ:')
  })
})

describe('§13 防退化架构检查（UCR-12 最终复审收口）', () => {
  it('13.1 唯一聊天输入舱：指定目录内原生 <textarea> 仅限显式登记的非聊天表单白名单', () => {
    const componentsRoot = join(repoRoot, 'src/renderer/src/components')
    const allowed = new Set([
      'src/renderer/src/components/chat/ConversationComposer.tsx',
      'src/renderer/src/components/board/DelegationsBoardPanel.tsx',
      'src/renderer/src/components/board/ProjectGroupInfo.tsx',
      'src/renderer/src/components/task-card/ArticlePackageEditor.tsx',
      'src/renderer/src/components/task-card/ContentPackageEditor.tsx',
      'src/renderer/src/components/task-card/QuickActions.tsx',
      'src/renderer/src/components/task-card/BasicInfoEditor.tsx',
      'src/renderer/src/components/task-card/PublishPanel.tsx'
    ])
    const found: string[] = []
    for (const sub of ['chat', 'board', 'agent-session', 'task-card']) {
      for (const file of walkFiles(join(componentsRoot, sub), (name) => name.endsWith('.tsx') && !name.includes('.test.'))) {
        const text = readFileSync(file, 'utf8')
        if (/<textarea\b/.test(text)) found.push(relPath(file))
      }
    }
    expect(found.sort()).toEqual([...allowed].sort())

    const memberTextareas = walkFiles(join(componentsRoot, 'member'), (name) => name.endsWith('.tsx') && !name.includes('.test.'))
      .filter((file) => /<textarea\b/.test(readFileSync(file, 'utf8')))
      .map(relPath)
    expect(memberTextareas).toEqual(['src/renderer/src/components/member/MemberProfileFields.tsx'])
  })

  it('13.2 唯一用户气泡：全部生产组件仅 UserMessageBubble 出现 bg-user-bubble 样式串', () => {
    const componentsRoot = join(repoRoot, 'src/renderer/src/components')
    const offenders = walkFiles(componentsRoot, (name) => name.endsWith('.tsx') && !name.includes('.test.'))
      .filter((file) => readFileSync(file, 'utf8').includes('bg-user-bubble'))
      .map(relPath)
    expect(offenders).toEqual(['src/renderer/src/components/chat/UserMessageBubble.tsx'])
  })

  it('13.3 唯一成员资料草稿：无平行 Draft 三元组；孤儿旧资料组件已删除且旧资料 IPC 兼容保留', () => {
    const roots = [
      join(repoRoot, 'src/renderer/src'),
      join(repoRoot, 'src/shared'),
      join(repoRoot, 'src/utility')
    ]
    const draftOffenders: string[] = []
    const declRegex = /(?:interface\s+\w*Draft\w*\s*(?:extends\s+[^\{]+)?\{|type\s+\w*Draft\w*\s*=\s*\{)([\s\S]*?)\}/g
    for (const root of roots) {
      for (const file of walkFiles(root, (name) => /\.(ts|tsx)$/.test(name) && !name.includes('.test.'))) {
        const rel = relPath(file)
        if (rel === 'src/shared/member-contracts.ts') continue
        const text = readFileSync(file, 'utf8')
        for (const match of text.matchAll(declRegex)) {
          const body = match[1] ?? ''
          const hasLegacyTriple = /\bname\s*:\s*string\b/.test(body) &&
            /\btagline\s*:\s*string\b/.test(body) &&
            /\binstructions\s*:\s*string\b/.test(body)
          const hasLegacyTeamTriple = /\bdisplayName\s*:/.test(body) &&
            /\bresponsibility\s*:/.test(body) &&
            /\bsystemPrompt\s*:/.test(body)
          if (hasLegacyTriple || hasLegacyTeamTriple) draftOffenders.push(`${rel}#${match[0].slice(0, 60)}`)
        }
      }
    }
    expect(draftOffenders).toEqual([])
    expect(readSrc('src/shared/member-contracts.ts')).toContain('export type MemberProfileDraft =')
    expect(readSrc('src/renderer/src/components/member/MemberProfileFields.tsx')).toContain('MemberProfileDraft')

    for (const orphan of [
      'src/renderer/src/components/bot/BotProfileSection.tsx',
      'src/renderer/src/components/bot/AgentProfileFields.tsx',
      'src/renderer/src/components/bot/BotExecutorsSection.tsx',
      'src/renderer/src/components/bot/BotMemorySection.tsx',
      'src/renderer/src/components/bot/ProjectDirectorySection.tsx'
    ]) {
      expect(existsSync(join(repoRoot, orphan)), orphan).toBe(false)
    }
    const rendererFiles = walkFiles(join(repoRoot, 'src/renderer/src'), (name) => /\.(ts|tsx)$/.test(name) && !name.includes('.test.'))
    for (const file of rendererFiles) {
      const text = readFileSync(file, 'utf8')
      expect(text, relPath(file)).not.toMatch(/import\s+(?:type\s+)?[^'"]*\bBotProfileSection\b[^'"]*\s+from/)
      expect(text, relPath(file)).not.toMatch(/import\s+(?:type\s+)?[^'"]*\bAgentProfileFields\b[^'"]*\s+from/)
      expect(text, relPath(file)).not.toContain('BotProfileDraft')
      expect(text, relPath(file)).not.toMatch(/from ['"][^'"]*(?:BotMemorySection|ProjectDirectorySection|BotExecutorsSection)['"]/)
    }

    for (const path of ['src/shared/ipc.ts', 'src/preload/index.ts', 'src/utility/index.ts']) {
      expect(readSrc(path)).toContain('BOT_PROFILE_GET')
      expect(readSrc(path)).toContain('BOT_PROFILE_UPDATE')
    }
  })

  it('13.4 shared 纯净度：src/shared 所有文件禁止导入 react/electron/@renderer/utility', () => {
    for (const file of walkFiles(join(repoRoot, 'src/shared'), (name) => name.endsWith('.ts'))) {
      const text = readFileSync(file, 'utf8')
      const specifiers = [...text.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)]
        .map((m) => m[1]!)
      for (const spec of specifiers) {
        expect(['react', 'electron'].includes(spec) || spec.startsWith('@renderer'), `${relPath(file)} -> ${spec}`).toBe(false)
        expect(spec.split('/').includes('utility'), `${relPath(file)} -> ${spec}`).toBe(false)
      }
    }
  })

  it('13.5 块穷尽与 13.6 DTO 对齐源码契约：assertNever 收口与 satisfies 映射', () => {
    expect(readSrc('src/shared/chat/presentation.ts')).toContain("Record<ChatBlock['kind']")
    expect(readSrc('src/shared/chat/presentation.ts')).toContain('assertNever(block)')
    expect(readSrc('src/renderer/src/components/chat/MessageBlockRenderer.tsx')).toContain('assertNever(block)')
    expect(readSrc('src/utility/db/bot-messages.ts')).toContain('satisfies BotMessage')
    expect(readSrc('src/utility/members/member-profile-repository.ts')).toContain('satisfies MemberSummary')
    expect(readSrc('src/utility/members/member-profile-repository.ts')).toContain('satisfies MemberProfileDetail')
  })

  it('13.7 JSON 运行时校验：指针/聊天投影/成员仓储不裸 JSON.parse as T，非法指针安全拒绝', () => {
    const guarded = [
      'src/utility/chat/conversation-message-reader.ts',
      'src/utility/chat/chat-message-projector.ts',
      'src/utility/db/bot-message-quotes.ts',
      'src/utility/members/member-profile-repository.ts',
      'src/renderer/src/store/conversation-quote.ts',
      'src/renderer/src/components/agent-session/live-stream-state.ts'
    ]
    for (const file of guarded) {
      const text = readSrc(file)
      expect(text, file).not.toMatch(/JSON\.parse\([^)]*\)\s+as\s+[A-Z{]/)
    }
    expect(readSrc('src/utility/chat/chat-message-projector.ts')).toContain('export function parseQuotedMessageRef')
    expect(readSrc('src/utility/db/bot-message-quotes.ts')).toContain('parseQuotedMessageRef')
  })

  it('13.8 独立群导航与统一目录/流式防线：project-team 独立视图、无看板工作群页签、单一目录订阅', () => {
    expect(PROJECT_BOARD_TABS.map((t) => t.id)).not.toContain('team')
    expect(PROJECT_BOARD_TABS.map((t) => t.label)).not.toContain('工作群')
    expect(readSrc('src/renderer/src/components/LeftSidebar.tsx')).toContain("setMainView('project-team')")
    const appSource = readSrc('src/renderer/src/App.tsx')
    expect(appSource).toContain("case 'project-team':")
    expect(appSource).toContain('memberChat ? <AgentSessionPanel followUp /> : <ProjectTeamChatPanel />')
    expect(readSrc('src/renderer/src/components/agent-session/AgentSessionPanel.tsx')).toContain('member-follow-up-back')

    expect(readSrc('src/renderer/src/components/chat/ChatStream.tsx')).toContain('useProjectMemberDirectory(')
    expect(readSrc('src/renderer/src/components/chat/ChatStream.tsx')).not.toContain('window.ade.team.members(')
    expect(readSrc('src/renderer/src/components/agent-session/AgentSessionPanel.tsx')).toContain('useProjectMemberDirectory(')
    expect(readSrc('src/renderer/src/components/agent-session/AgentSessionPanel.tsx')).not.toContain('window.ade.team?.members')
  })

  it('13.9 UI 精简后入口保留：项目目录与共享记忆归口项目设置，管家配置旧入口映射到成员资料', () => {
    const sidebar = readSrc('src/renderer/src/components/LeftSidebar.tsx')
    for (const id of ['nav-project-group', 'nav-project-board']) {
      expect(sidebar, id).toContain(`data-testid="${id}"`)
    }
    expect(sidebar).not.toContain('data-testid="nav-agent-session"')
    expect(sidebar).not.toContain('data-testid="nav-project-manager"')
    expect(sidebar).toContain("setMainView('project-team')")
    const projectSettings = readSrc('src/renderer/src/components/settings/ProjectSettingsPanel.tsx')
    expect(projectSettings).toContain('ProjectDirectorySettingsSection')
    expect(projectSettings).toContain('ProjectMemorySettingsSection')
    expect(projectSettings).toContain('TeamMemorySettingsSection')
    const rightPanel = readSrc('src/renderer/src/components/right-panel/RightPanel.tsx')
    expect(rightPanel).toContain("rightPanelTab === 'bot' ? 'group' : rightPanelTab")
    expect(readSrc('src/renderer/src/components/bot/BotSettingsPanel.tsx')).toContain("section: 'runtime'")
  })
})
