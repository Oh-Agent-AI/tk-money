/**
 * V1.5 管家组队能力可见化 §3 A 类用例：提示词登记与同源校验。
 *
 * - A1：ACTION_PAYLOAD_GUIDE（经理提示词装配后的实际文本）含两个动作的 kind、
 *   两行 payload 说明与硬规则。
 * - A2：提示词「kind 只能是」清单与 manager-executor 的 MANAGER_ACTION_KINDS 完全相等
 *   （双向：执行器多一个或提示词多一个都失败）。以后加动作忘了登记提示词，这条直接红。
 * - A3：targetRef / expectedVersion 的说明与执行器预检一致
 *   （邀请：项目 id / 0；停用：memberId / 成员 version）。
 * - C7：经典对话路径的两个提示词都含 MEMBER_CLAIM_RULE_TEXT 同一常量。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MANAGER_ACTION_KINDS } from '../bot/manager-executor'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { buildActionPrompt, buildConversationPrompt } from '../bot/conversation'
import { MEMBER_CLAIM_RULE_TEXT } from '../bot/creation-claim'
import { AdeStore } from '../db/store'

let store: AdeStore
let projectId: string
let prompt: string

beforeAll(() => {
  store = new AdeStore(':memory:')
  projectId = store.createProject({ name: 'V1.5 提示词同源项目', category: 'SaaS' }).id
  prompt = buildManagerPrompt({ store, projectId, text: '请创建一个 sub Agent 用来分析视频' }).prompt
})

afterAll(() => {
  store.close()
})

function promptKindList(): string[] {
  const line = prompt.split('\n').find((candidate) => candidate.startsWith('- kind 只能是：'))
  expect(line).toBeDefined()
  return line!
    .slice('- kind 只能是：'.length)
    .split('|')
    .map((kind) => kind.trim())
    .filter((kind) => kind.length > 0)
}

describe('A 提示词登记与同源（V1.5 §3.A）', () => {
  it('A1 kind 清单含 team_member_invite 与 team_member_deactivate，有两行 payload 说明与硬规则', () => {
    const kinds = promptKindList()
    expect(kinds).toContain('team_member_invite')
    expect(kinds).toContain('team_member_deactivate')
    // 两行 payload 说明（§2.1 的字段清单，取值以执行器预检为准）
    expect(prompt).toContain('- team_member_invite: { displayName, role?, responsibility?, runtimeId?, mode?: "discuss"|"work", reason?, tools?, estimatedCostUsd?, reuseExisting?, separateIdentity?, parallelReason? }')
    // V1.5 按档案给成员选引擎（§2.4）追加在邀请行末尾的两句：省略 runtimeId 按档案选、任务按角色绑定执行
    expect(prompt).toContain('省略 runtimeId 时宿主按能力档案选引擎：角色绑定的引擎对成员可用就用它，否则选一个成员结论为可用的引擎，回执里写明。建成员之前先用 get_runtime_capabilities 看结论。')
    expect(prompt).toContain('任务执行用的是角色绑定的引擎；角色绑定的引擎对成员不可用时，规划出来的任务会被拒——先请 CEO 改角色绑定，或改派给绑定了可用引擎的角色。')
    expect(prompt).toContain('- team_member_deactivate: { memberId, strategy: "wait"|"handoff"|"cancel", handoffToMemberId?, reason? }')
    // 硬规则一句（§2.1 末尾）
    expect(prompt).toContain('创建与停用执行成员只有这两个动作。')
    expect(prompt).toContain('宿主回执为 applied 之前，不得以任何措辞宣称成员已创建、已加入、已运行或已停用')
    expect(prompt).toContain('你在本回合里自己做的分析不是成员，也不能说成新建了一个 Agent')
    expect(prompt).toContain('如实说明缺什么，并引导到「群与成员」面板手动创建')
  })

  it('A2 提示词 kind 清单与 MANAGER_ACTION_KINDS 完全相等（多一个、少一个都失败）', () => {
    const promptKinds = promptKindList()
    const executorKinds = [...MANAGER_ACTION_KINDS]
    // 集合相等：先各自去重排序再逐项比较，双向都覆盖
    expect([...new Set(promptKinds)].sort()).toEqual([...new Set(executorKinds)].sort())
    expect(promptKinds).toHaveLength(executorKinds.length)
    expect(new Set(promptKinds).size).toBe(promptKinds.length)
  })

  it('A3 targetRef / expectedVersion 说明与执行器预检一致（邀请：项目 id / 0；停用：memberId / 成员版本）', () => {
    // 执行器预检（manager-executor.ts createActionHost）：邀请 targetRef === projectId、版本 0；
    // 停用 targetRef === payload.memberId、版本 teamMemberVersion(member)。提示词必须与之一致。
    expect(prompt).toContain('targetRef 用项目 id，expectedVersion 用 0')
    expect(prompt).toContain('targetRef 用 memberId，expectedVersion 用该成员 version')
    expect(prompt).toContain('outcome 是 waiting 时成员仍处于启用，不能说成已停用')
  })

  it('C7 两个经典提示词都含 MEMBER_CLAIM_RULE_TEXT（同一常量）', () => {
    const actionPrompt = buildActionPrompt('', '小管', '', '请创建一个 sub Agent 用来分析视频')
    const conversationPrompt = buildConversationPrompt('【项目】测试', '小管', '', '请创建一个 sub Agent 用来分析视频')
    expect(actionPrompt).toContain(MEMBER_CLAIM_RULE_TEXT)
    expect(conversationPrompt).toContain(MEMBER_CLAIM_RULE_TEXT)
    // 动作模式在「回复要求」段、信封模式在「输出约定」段里
    const actionRequirement = actionPrompt.split('\n').find((line) => line.startsWith('【回复要求】'))
    expect(actionRequirement).toBeDefined()
    expect(actionRequirement!).toContain(MEMBER_CLAIM_RULE_TEXT)
    expect(conversationPrompt.split('\n').some((line) => line === `- ${MEMBER_CLAIM_RULE_TEXT}`)).toBe(true)
  })
})
