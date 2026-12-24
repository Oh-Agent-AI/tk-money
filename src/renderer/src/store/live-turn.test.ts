import { describe, expect, it } from 'vitest'
import type {
  AgentSessionEvent,
  AgentSessionEventRecord,
  AgentSessionPhase,
  AgentSessionStage,
  AgentSessionStatusRecord
} from '@shared/contracts'
import { REPAIRING_FORMAT_TEXT } from '@shared/bot-turn-copy'
import {
  liveTurnTextPreview,
  reduceLiveTurn,
  stageLabel,
  stageText,
  type LiveTurnState
} from './live-turn'

function statusRecord(overrides: Partial<AgentSessionStatusRecord> = {}): AgentSessionStatusRecord {
  return {
    sessionId: 's1',
    projectId: 'p1',
    surface: 'bot',
    phase: 'interpret',
    stage: 'submitted',
    at: 1000,
    ...overrides
  }
}

function eventRecord(
  type: AgentSessionEvent['type'],
  payload: unknown,
  overrides: Partial<Omit<AgentSessionEventRecord, 'event'>> = {}
): AgentSessionEventRecord {
  return {
    sessionId: 's1',
    projectId: 'p1',
    surface: 'bot',
    phase: 'interpret',
    event: { id: 'e1', sessionId: 's1', seq: 1, type, payload, createdAt: '2026-12-12T00:00:00.000Z' },
    ...overrides
  }
}

/** 先用一条 submitted 状态记录开一个回合，作为后续用例的起点 */
function startedTurn(): LiveTurnState {
  const state = reduceLiveTurn(null, statusRecord())
  expect(state).not.toBeNull()
  return state as LiveTurnState
}

describe('reduceLiveTurn 新建回合', () => {
  it('status 记录开启一个新回合，startedAt 取提交时间', () => {
    const state = reduceLiveTurn(null, statusRecord({ at: 5000 }))
    expect(state).toEqual({
      sessionId: 's1',
      projectId: 'p1',
      phase: 'interpret',
      stage: 'submitted',
      startedAt: 5000,
      promptStartedAt: 5000,
      thought: '',
      text: '',
      tools: [],
      repair: false,
      streamKey: 'streaming:s1:5000',
      turnId: null,
      attemptId: null,
      attribution: 'unknown'
    })
  })

  it('换会话的 status 记录开启新回合并换 projectId', () => {
    const previous = startedTurn()
    const next = reduceLiveTurn(previous, statusRecord({ sessionId: 's2', projectId: 'p9', at: 7000 }))
    expect(next?.sessionId).toBe('s2')
    expect(next?.projectId).toBe('p9')
    expect(next?.startedAt).toBe(7000)
    expect(next?.thought).toBe('')
    expect(next?.text).toBe('')
    expect(next?.tools).toEqual([])
    expect(next?.repair).toBe(false)
  })

  it('事件记录先于 status 到达时被忽略', () => {
    expect(reduceLiveTurn(null, eventRecord('thought', { text: '先到的思考' }))).toBeNull()
  })
})

describe('reduceLiveTurn 同会话新 prompt', () => {
  it('保留 startedAt 与项目，更新相位阶段，清空思考与工具行', () => {
    let state = startedTurn()
    state = reduceLiveTurn(state, eventRecord('thought', { text: 'interpret 的思考' })) as LiveTurnState
    state = reduceLiveTurn(
      state,
      eventRecord('tool', { id: 't1', title: '读文件', status: 'running' })
    ) as LiveTurnState
    const next = reduceLiveTurn(
      state,
      statusRecord({ phase: 'plan', stage: 'submitted', at: 9000 })
    )
    expect(next).toEqual({
      sessionId: 's1',
      projectId: 'p1',
      phase: 'plan',
      stage: 'submitted',
      startedAt: 1000,
      promptStartedAt: 9000,
      thought: '',
      text: '',
      tools: [],
      repair: false,
      streamKey: 'streaming:s1:1000',
      turnId: null,
      attemptId: null,
      attribution: 'unknown'
    })
  })

  it('thinking / writing 只推进阶段与相位，不清空内容', () => {
    let state = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: 'plan', stage: 'thinking', at: 2000 })
    )
    expect(state?.stage).toBe('thinking')
    expect(state?.phase).toBe('plan')
    state = reduceLiveTurn(state, eventRecord('thought', { text: '计划思考' }))
    state = reduceLiveTurn(state, statusRecord({ phase: 'plan', stage: 'writing', at: 3000 }))
    expect(state?.stage).toBe('writing')
    expect(state?.thought).toBe('计划思考')
    // 只有 submitted（新 prompt）才更新 promptStartedAt；thinking / writing 不动时间戳
    expect(state?.startedAt).toBe(1000)
    expect(state?.promptStartedAt).toBe(1000)
  })
})

describe('reduceLiveTurn 修复回合（spec 5.3）', () => {
  it('submitted 状态带 repair 时置真；随后的 thinking / writing 保持标记', () => {
    let state = startedTurn()
    state = reduceLiveTurn(state, statusRecord({ stage: 'submitted', repair: true, at: 6000 })) as LiveTurnState
    expect(state?.repair).toBe(true)
    state = reduceLiveTurn(state, statusRecord({ stage: 'thinking', repair: true, at: 6100 })) as LiveTurnState
    expect(state?.repair).toBe(true)
    state = reduceLiveTurn(state, statusRecord({ stage: 'writing', repair: true, at: 6200 })) as LiveTurnState
    expect(state?.repair).toBe(true)
  })

  it('普通回合（不带 repair 字段）置假；修复回合结束后又是一条普通 prompt 时置回假', () => {
    let state = startedTurn()
    state = reduceLiveTurn(state, statusRecord({ stage: 'submitted', repair: true, at: 6000 })) as LiveTurnState
    expect(state?.repair).toBe(true)
    state = reduceLiveTurn(state, statusRecord({ stage: 'submitted', at: 7000 })) as LiveTurnState
    expect(state?.repair).toBe(false)
    // 新 prompt 的思考与工具行照旧清空，repair 之外的处理不变
    expect(state?.thought).toBe('')
    expect(state?.tools).toEqual([])
    expect(state?.startedAt).toBe(1000)
    expect(state?.promptStartedAt).toBe(7000)
  })

  it('换会话开启的新回合按记录里的 repair 判', () => {
    const state = reduceLiveTurn(null, statusRecord({ sessionId: 's9', repair: true, at: 8000 }))
    expect(state?.repair).toBe(true)
  })

  it('修复回合的状态文案是「正在让 Agent 修正格式」，summarize 相位的规则优先级不变', () => {
    expect(REPAIRING_FORMAT_TEXT).toBe('正在让 Agent 修正格式')
    // repair 标记只在 submitted 记录上设置：先提交一次修复 prompt，再推进到目标阶段
    const repairTurn = (phase: AgentSessionPhase | null, stage: AgentSessionStage) =>
      stageLabel(
        reduceLiveTurn(
          reduceLiveTurn(
            startedTurn(),
            statusRecord({ phase, stage: 'submitted', repair: true })
          ),
          statusRecord({ phase, stage, repair: true })
        ) as LiveTurnState
      )
    expect(repairTurn('interpret', 'submitted')).toBe('正在让 Agent 修正格式')
    expect(repairTurn('interpret', 'thinking')).toBe('正在让 Agent 修正格式')
    expect(repairTurn('interpret', 'writing')).toBe('正在让 Agent 修正格式')
    // summarize 相位：writing 仍然是「正在整理这段对话」
    expect(repairTurn('summarize', 'writing')).toBe('正在整理这段对话')
    // 不带 repair 时所有文案照旧
    expect(stageLabel(startedTurn())).toBe('已提交')
    expect(
      stageLabel(reduceLiveTurn(startedTurn(), statusRecord({ stage: 'writing' })) as LiveTurnState)
    ).toBe('正在回复')
  })

  it('stageText 的 repair 参数独立可用，缺省为普通回合', () => {
    expect(stageText('submitted', 'interpret', true)).toBe('正在让 Agent 修正格式')
    expect(stageText('submitted', 'interpret')).toBe('已提交')
    expect(stageText('thinking', null, true)).toBe('正在让 Agent 修正格式')
    expect(stageText('writing', 'plan', true)).toBe('正在让 Agent 修正格式')
    expect(stageText('writing', 'plan')).toBe('正在制定计划')
  })
})

describe('stageLabel', () => {
  it('submitted 与 thinking 的文案不区分相位', () => {
    expect(stageLabel(startedTurn())).toBe('已提交')
    expect(
      stageLabel(
        reduceLiveTurn(startedTurn(), statusRecord({ phase: 'plan', stage: 'thinking' })) as LiveTurnState
      )
    ).toBe('思考中')
  })

  it('writing + plan 是「正在制定计划」', () => {
    const state = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: 'plan', stage: 'writing' })
    ) as LiveTurnState
    expect(stageLabel(state)).toBe('正在制定计划')
  })

  it('writing + interpret 与 phase 为 null 都是「正在回复」', () => {
    const interpret = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: 'interpret', stage: 'writing' })
    ) as LiveTurnState
    expect(stageLabel(interpret)).toBe('正在回复')
    const nullPhase = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: null, stage: 'writing' })
    ) as LiveTurnState
    expect(stageLabel(nullPhase)).toBe('正在回复')
  })

  it('writing + summarize 是「正在整理这段对话」（换会话前的整理，spec §5.4）', () => {
    const state = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: 'summarize', stage: 'writing' })
    ) as LiveTurnState
    expect(stageLabel(state)).toBe('正在整理这段对话')
    // 已提交阶段不区分相位，与 interpret / plan 一致
    const submitted = reduceLiveTurn(
      startedTurn(),
      statusRecord({ phase: 'summarize', stage: 'submitted' })
    ) as LiveTurnState
    expect(stageLabel(submitted)).toBe('已提交')
  })
})

describe('reduceLiveTurn 思考文字', () => {
  it('追加每个增量片段', () => {
    let state = reduceLiveTurn(startedTurn(), eventRecord('thought', { text: '第一段' }))
    state = reduceLiveTurn(state, eventRecord('thought', { text: '第二段' }))
    expect(state?.thought).toBe('第一段第二段')
  })

  it('非字符串 payload 不改状态', () => {
    const state = startedTurn()
    expect(reduceLiveTurn(state, eventRecord('thought', { text: 42 }))).toBe(state)
  })

  it('超过上限时保留末尾', () => {
    let state: LiveTurnState | null = startedTurn()
    // 每段 4KB 用不同字母标记，方便判断保留了哪几段
    const chunk = (mark: string): string => mark.repeat(4 * 1024)
    state = reduceLiveTurn(state, eventRecord('thought', { text: chunk('a') }))
    state = reduceLiveTurn(state, eventRecord('thought', { text: chunk('b') }))
    state = reduceLiveTurn(state, eventRecord('thought', { text: chunk('c') }))
    state = reduceLiveTurn(state, eventRecord('thought', { text: chunk('d') }))
    // 恰好 16KB：不截断
    expect(state?.thought.length).toBe(16 * 1024)
    state = reduceLiveTurn(state, eventRecord('thought', { text: chunk('e') }))
    // 超限后仍保留末尾 16KB：第一段被丢掉，第二段顶到开头
    expect(state?.thought.length).toBe(16 * 1024)
    expect(state?.thought.startsWith(chunk('a'))).toBe(false)
    expect(state?.thought.startsWith(chunk('b'))).toBe(true)
  })
})

describe('reduceLiveTurn 工具行', () => {
  it('同一 id 的后续事件更新标题与状态，不追加新行', () => {
    let state = reduceLiveTurn(
      startedTurn(),
      eventRecord('tool', { id: 't1', title: '读文件', status: 'running' })
    )
    state = reduceLiveTurn(
      state,
      eventRecord('tool', { id: 't1', title: '读文件', status: 'done' })
    )
    expect(state?.tools).toEqual([{ id: 't1', title: '读文件', label: null, status: 'done' }])
  })

  it('title 缺省为「工具调用」，status 缺省为空串', () => {
    const state = reduceLiveTurn(startedTurn(), eventRecord('tool', { id: 't2' }))
    expect(state?.tools).toEqual([{ id: 't2', title: '工具调用', label: null, status: '' }])
  })

  it('标题里有宿主工具名时带中文标签，原始标题保留', () => {
    const state = reduceLiveTurn(
      startedTurn(),
      eventRecord('tool', { id: 't3', title: 'mcp__tk-money-ade__ade_status_report', status: 'running' })
    )
    expect(state?.tools).toEqual([
      { id: 't3', title: 'mcp__tk-money-ade__ade_status_report', label: '汇报进展', status: 'running' }
    ])
  })

  it('认不出的标题 label 为 null；后续事件换成宿主工具标题时标签跟着更新', () => {
    let state = reduceLiveTurn(
      startedTurn(),
      eventRecord('tool', { id: 't4', title: 'Ran command: npm run build', status: 'running' })
    )
    expect(state?.tools[0]?.label).toBeNull()
    state = reduceLiveTurn(
      state,
      eventRecord('tool', { id: 't4', title: 'ade_project_read', status: 'done' })
    )
    expect(state?.tools).toEqual([
      { id: 't4', title: 'ade_project_read', label: '读取项目', status: 'done' }
    ])
  })

  it('缺 id 的事件不改状态', () => {
    const state = startedTurn()
    expect(reduceLiveTurn(state, eventRecord('tool', { title: '无 id' }))).toBe(state)
  })

  it('最多保留最后 12 条，丢最旧的', () => {
    let state: LiveTurnState | null = startedTurn()
    for (let i = 1; i <= 14; i += 1) {
      state = reduceLiveTurn(state, eventRecord('tool', { id: `t${i}`, title: `工具${i}` }))
    }
    expect(state?.tools).toHaveLength(12)
    expect(state?.tools[0]?.id).toBe('t3')
    expect(state?.tools[11]?.id).toBe('t14')
    // 被截掉的旧行再更新时按「追加」处理，排到最新，总数仍受上限约束
    state = reduceLiveTurn(
      state,
      eventRecord('tool', { id: 't1', title: '工具1', status: 'done' })
    )
    expect(state?.tools).toHaveLength(12)
    expect(state?.tools[11]).toEqual({ id: 't1', title: '工具1', label: null, status: 'done' })
    expect(state?.tools[0]?.id).toBe('t4')
  })
})

describe('reduceLiveTurn 面板记录忽略', () => {
  it('surface 为 panel 的 status 记录原样返回', () => {
    const state = startedTurn()
    const record = statusRecord({ surface: 'panel', stage: 'submitted', at: 8000 })
    expect(reduceLiveTurn(state, record)).toBe(state)
    expect(reduceLiveTurn(null, record)).toBeNull()
  })

  it('surface 为 panel 的事件记录原样返回', () => {
    const state = startedTurn()
    const record = eventRecord('thought', { text: '面板思考' }, { surface: 'panel' })
    expect(reduceLiveTurn(state, record)).toBe(state)
  })

  it('其他事件类型（plan / usage / turn-end 等）不改状态', () => {
    const state = startedTurn()
    expect(reduceLiveTurn(state, eventRecord('plan', {}))).toBe(state)
    expect(reduceLiveTurn(state, eventRecord('turn-end', {}))).toBe(state)
    expect(reduceLiveTurn(state, eventRecord('usage', { totalTokens: 10 }))).toBe(state)
  })
})

describe('reduceLiveTurn 回复文字', () => {
  it('追加每个 text 增量片段', () => {
    let state = reduceLiveTurn(startedTurn(), eventRecord('text', { text: '{"reply":"你' }))
    state = reduceLiveTurn(state, eventRecord('text', { text: '好"}' }))
    expect(state?.text).toBe('{"reply":"你好"}')
  })

  it('非字符串 payload 不改状态', () => {
    const state = startedTurn()
    expect(reduceLiveTurn(state, eventRecord('text', { text: 1 }))).toBe(state)
  })

  it('新 prompt 清空上一条 prompt 的回复文字', () => {
    let state = reduceLiveTurn(startedTurn(), eventRecord('text', { text: '上一段' }))
    state = reduceLiveTurn(state, statusRecord({ stage: 'submitted', at: 3000 })) as LiveTurnState
    expect(state.text).toBe('')
  })

  it('超过 64KB 时保留开头', () => {
    let state: LiveTurnState | null = startedTurn()
    const chunk = (mark: string): string => mark.repeat(8 * 1024)
    for (const mark of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
      state = reduceLiveTurn(state, eventRecord('text', { text: chunk(mark) }))
    }
    expect(state?.text.length).toBe(64 * 1024)
    expect(state?.text.startsWith(chunk('a'))).toBe(true)
    expect(state?.text.includes(chunk('j'))).toBe(false)
  })
})

describe('P1-2：实时回合的稳定身份与记录级锚点', () => {
  it('稳定 streamKey 在同一回合内恒定，换会话才生成新 key', () => {
    let state = startedTurn()
    expect(state.streamKey).toBe('streaming:s1:1000')
    state = reduceLiveTurn(state, eventRecord('text', { text: '正文' })) as LiveTurnState
    state = reduceLiveTurn(state, statusRecord({ stage: 'thinking', at: 1500 })) as LiveTurnState
    state = reduceLiveTurn(state, statusRecord({ stage: 'writing', at: 1800 })) as LiveTurnState
    expect(state.streamKey).toBe('streaming:s1:1000')
    // 同会话的新 prompt（submitted）沿用同一回合 key，内容照旧清空
    state = reduceLiveTurn(state, statusRecord({ stage: 'submitted', at: 3000 })) as LiveTurnState
    expect(state.streamKey).toBe('streaming:s1:1000')
    expect(state.text).toBe('')

    const nextSession = reduceLiveTurn(
      state,
      statusRecord({ sessionId: 's2', projectId: 'p2', at: 7000 })
    )
    expect(nextSession?.streamKey).toBe('streaming:s2:7000')
  })

  it('记录级锚点随 status / 事件记录写入，旧记录缺省时不覆盖已知锚点', () => {
    const state = reduceLiveTurn(
      null,
      statusRecord({
        at: 1000,
        turnId: 'turn-1',
        attemptId: 'attempt-1',
        attribution: 'known'
      })
    )
    expect(state).toMatchObject({
      streamKey: 'streaming:s1:1000',
      turnId: 'turn-1',
      attemptId: 'attempt-1',
      attribution: 'known'
    })

    // 旧记录不带任何锚点字段：保留已知锚点
    const legacy = reduceLiveTurn(state, eventRecord('text', { text: '旧记录正文' }))
    expect(legacy).toMatchObject({
      turnId: 'turn-1',
      attemptId: 'attempt-1',
      attribution: 'known',
      text: '旧记录正文'
    })
  })

  it('锚点变化（unknown → known 或换锚点）只记录，不因此丢弃已累积正文与思考', () => {
    let state = reduceLiveTurn(startedTurn(), eventRecord('text', { text: '前半段' }))
    state = reduceLiveTurn(state, eventRecord('thought', { text: '思考A' }))
    expect(state?.turnId).toBeNull()
    expect(state?.attribution).toBe('unknown')

    // 同一回合的 record 从 unknown 变为 known：只采纳锚点，不清空正文
    state = reduceLiveTurn(
      state,
      eventRecord(
        'text',
        { text: '后半段' },
        { turnId: 'turn-1', attemptId: 'attempt-1', attribution: 'known' }
      )
    )
    expect(state?.text).toBe('前半段后半段')
    expect(state?.thought).toBe('思考A')
    expect(state?.turnId).toBe('turn-1')
    expect(state?.attemptId).toBe('attempt-1')
    expect(state?.attribution).toBe('known')

    // 锚点再次变化（含 thinking 阶段）：只更新记录，绝不丢正文
    state = reduceLiveTurn(
      state,
      statusRecord({
        phase: 'plan',
        stage: 'thinking',
        at: 2000,
        turnId: 'turn-2',
        attemptId: 'attempt-2',
        attribution: 'known'
      })
    )
    expect(state?.text).toBe('前半段后半段')
    expect(state?.thought).toBe('思考A')
    expect(state?.turnId).toBe('turn-2')
    expect(state?.attemptId).toBe('attempt-2')
    expect(state?.streamKey).toBe('streaming:s1:1000')
  })
})

describe('liveTurnTextPreview', () => {
  it('不是 JSON 的自然语言原样返回', () => {
    expect(liveTurnTextPreview('正在整理这周的投放数据')).toBe('正在整理这周的投放数据')
  })

  it('JSON 还没写到 reply 的值时返回空串', () => {
    expect(liveTurnTextPreview('')).toBe('')
    expect(liveTurnTextPreview('{')).toBe('')
    expect(liveTurnTextPreview('{"rep')).toBe('')
    expect(liveTurnTextPreview('{"reply":')).toBe('')
    expect(liveTurnTextPreview('{"reply":null}')).toBe('')
  })

  it('边生成边提取 reply 字符串，未闭合也能显示', () => {
    expect(liveTurnTextPreview('{"reply":"收')).toBe('收')
    expect(liveTurnTextPreview('{"reply":"收到，这就去查')).toBe('收到，这就去查')
    expect(liveTurnTextPreview('{"reply":"收到","actions":[]}')).toBe('收到')
  })

  it('处理转义、换行与 unicode 转义；未完成的转义先跳过', () => {
    expect(liveTurnTextPreview('{"reply":"第一行\\n第二')).toBe('第一行\n第二')
    expect(liveTurnTextPreview('{"reply":"他说\\"好\\""}')).toBe('他说"好"')
    expect(liveTurnTextPreview('{"reply":"\\u6536\\u5230"}')).toBe('收到')
    expect(liveTurnTextPreview('{"reply":"\\u6536\\u52')).toBe('收')
    expect(liveTurnTextPreview('{"reply":"结尾\\')).toBe('结尾')
  })

  it('问候语后的 JSON 也提取 reply，不显示 JSON 外壳', () => {
    expect(liveTurnTextPreview('好的，{"reply":"这就处理"}')).toBe('这就处理')
  })
})
