import { describe, expect, it } from 'vitest'
import type { AgentSessionEvent, AgentSessionEventRecord } from '@shared/contracts'
import { pushLiveBuffer, replayWithLive, takeLiveBuffer } from './replay'

function event(id: string, seq: number, text: string, createdAt = new Date(2026, 11, 14).toISOString()): AgentSessionEvent {
  return { id, sessionId: 'sess_1', seq, type: 'text', payload: { text }, createdAt }
}

function record(event: AgentSessionEvent): AgentSessionEventRecord {
  return { sessionId: event.sessionId, event, projectId: 'proj_1', surface: 'panel', phase: null }
}

describe('replayWithLive（历史回放与实时事件合并，2026-12-14 审查）', () => {
  it('没有实时缓冲时原样返回历史', () => {
    const history = [event('e1', 1, '你好'), event('e2', 2, '回复')]
    expect(replayWithLive(history, [])).toBe(history)
  })

  it('回放期间到达的事件按 seq 补在历史后面，不重复、不丢失', () => {
    const history = [event('e1', 1, '你好'), event('e2', 2, '回复')]
    const live = [
      record(event('e3', 3, '追问')),
      record(event('e4', 4, '再回复'))
    ]
    const merged = replayWithLive(history, live)
    expect(merged.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4'])
  })

  it('订阅里重复推过的已落库事件（seq 不大于历史末尾）不追加', () => {
    const history = [event('e1', 1, '你好'), event('e2', 2, '回复'), event('e3', 3, '追问')]
    const live = [record(event('e3', 3, '追问')), record(event('e4', 4, '再回复'))]
    const merged = replayWithLive(history, live)
    expect(merged.map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4'])
  })

  it('未持久化的流式增量（seq 为负）晚于历史最后一行的照常补回', () => {
    const t = (seconds: number) => new Date(2026, 11, 14, 10, 0, seconds).toISOString()
    const history = [event('e1', 1, '你好', t(1)), event('e2', 2, '回复的第一段', t(2))]
    const live = [
      record(event('s1', -5, '的第二段', t(3))),
      record(event('s2', -6, '的第三段', t(4)))
    ]
    const merged = replayWithLive(history, live)
    expect(merged.map((e) => e.id)).toEqual(['e1', 'e2', 's1', 's2'])
  })

  it('已经被冲进历史落库行的片段不再补回：按同类历史最后一行的落库时间裁剪（真实竞态里出过整段重复）', () => {
    const t = (seconds: number) => new Date(2026, 11, 14, 10, 0, seconds).toISOString()
    // 历史：最后一行落库于 10:00:05，内容覆盖了更早的片段
    const history = [
      event('e1', 1, '你好', t(1)),
      event('e2', 2, '第一段 第二段 第三段', t(5))
    ]
    const live = [
      // 冲进 e2 的旧片段（落库时间早于最后一行）：不补
      record(event('s1', -5, '第一段', t(3))),
      record(event('s2', -6, '第二段', t(4))),
      // 落库之后才到达的片段：补
      record(event('s3', -7, '第四段', t(6))),
      record(event('s4', -8, '第五段', t(7)))
    ]
    const merged = replayWithLive(history, live)
    expect(merged.map((e) => e.id)).toEqual(['e1', 'e2', 's3', 's4'])
  })

  it('空历史（新会话刚创建）只带实时事件', () => {
    const live = [record(event('e1', 1, '你好'))]
    expect(replayWithLive([], live).map((e) => e.id)).toEqual(['e1'])
  })
})

describe('pushLiveBuffer / takeLiveBuffer', () => {
  it('按会话分桶、超上限裁剪到保留数', () => {
    const buffer = new Map<string, AgentSessionEventRecord[]>()
    for (let i = 1; i <= 450; i++) {
      pushLiveBuffer(buffer, record(event(`e${i}`, i, `第${i}条`)))
    }
    pushLiveBuffer(buffer, record({ ...event('e451', 451, '另一条'), sessionId: 'sess_2' }))
    const kept = takeLiveBuffer(buffer, 'sess_1')
    expect(kept).toHaveLength(200)
    expect(kept[0].event.id).toBe('e251')
    expect(kept[199].event.id).toBe('e450')
    expect(takeLiveBuffer(buffer, 'sess_2')).toHaveLength(1)
    expect(takeLiveBuffer(buffer, 'sess_missing')).toEqual([])
  })
})
