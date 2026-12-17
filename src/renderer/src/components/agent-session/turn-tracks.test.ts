import { describe, expect, it } from 'vitest'
import {
  beginPending,
  beginTurn,
  bindTurn,
  endPending,
  endTurn,
  hasTurn,
  pendingCount,
  setTurnStage
} from './turn-tracks'

describe('turn-tracks（多会话在途状态，按会话记）', () => {
  it('两条会话并行时，结束一条只清它自己的条目', () => {
    let tracks = beginTurn({}, 'a')
    tracks = beginTurn(tracks, 'b')
    tracks = setTurnStage(tracks, 'a', 'thinking')
    tracks = setTurnStage(tracks, 'b', 'writing')

    tracks = endTurn(tracks, 'a')

    expect(hasTurn(tracks, 'a')).toBe(false)
    expect(hasTurn(tracks, 'b')).toBe(true)
    expect(tracks['b']).toBe('writing')
  })

  it('阶段值没变就返回原引用，变了才更新', () => {
    let tracks = beginTurn({}, 'a')
    const unchanged = setTurnStage(tracks, 'a', null)
    expect(unchanged).toBe(tracks)

    const changed = setTurnStage(tracks, 'a', 'thinking')
    expect(changed).not.toBe(tracks)
    expect(changed['a']).toBe('thinking')
  })

  it('结束不存在的回合是空操作', () => {
    const tracks = beginTurn({}, 'a')
    expect(endTurn(tracks, 'missing')).toBe(tracks)
    expect(hasTurn(tracks, 'a')).toBe(true)
  })

  it('回合已经结束后的迟到阶段通知不会重建在途条目', () => {
    let tracks = beginTurn({}, 'a')
    tracks = endTurn(tracks, 'a')
    const after = setTurnStage(tracks, 'a', 'thinking')
    expect(after).toBe(tracks)
    expect(hasTurn(after, 'a')).toBe(false)
  })

  it('在途启动按屏计数：别的屏建立会话不挡这一屏', () => {
    let pendings = beginPending({}, 'a')
    pendings = beginPending(pendings, 'a')
    pendings = beginPending(pendings, 'b')

    expect(pendingCount(pendings, 'a')).toBe(2)
    expect(pendingCount(pendings, 'c')).toBe(0)

    pendings = endPending(pendings, 'a')
    expect(pendingCount(pendings, 'a')).toBe(1)
    pendings = endPending(pendings, 'a')
    expect('a' in pendings).toBe(false)
  })

  it('结束不存在的在途启动是空操作，不会把别人的清掉', () => {
    const pendings = beginPending({}, 'b')
    const same = endPending(pendings, 'a')
    expect(same).toBe(pendings)
    expect(pendingCount(pendings, 'b')).toBe(1)
  })
})

describe('turn-tracks 跨回合迟到事件归属', () => {
  it('新回合绑定新 turnId 后，旧回合的迟到 status 不会污染新回合', () => {
    let tracks = beginTurn({}, 'a')
    tracks = bindTurn(tracks, 'a', 'turn-2')
    tracks = setTurnStage(tracks, 'a', 'thinking', 'turn-2')
    expect(tracks['a']).toBe('thinking')

    // 旧回合 turn-1 的迟到状态：忽略，新回合仍保持 thinking
    const late = setTurnStage(tracks, 'a', 'writing', 'turn-1')
    expect(late).toBe(tracks)
    expect(late['a']).toBe('thinking')
  })

  it('服务端标 unknown（turnId=null）或不带绑定的事件不污染当前新回合', () => {
    let tracks = beginTurn({}, 'a')
    // 未绑定前收到带 turnId 的状态：不能悄悄归属
    const beforeBind = setTurnStage(tracks, 'a', 'thinking', 'turn-2')
    expect(beforeBind).toBe(tracks)
    expect(beforeBind['a']).toBeNull()

    tracks = bindTurn(tracks, 'a', 'turn-2')
    const unknown = setTurnStage(tracks, 'a', 'writing', null)
    expect(unknown).toBe(tracks)
    expect(unknown['a']).toBeNull()
  })

  it('已绑定回合后，旧 turnId 的 endTurn 不能清掉新回合，旧 end 也不能抢绑', () => {
    let tracks = beginTurn({}, 'a')
    tracks = bindTurn(tracks, 'a', 'turn-2')
    const rebind = bindTurn(tracks, 'a', 'turn-1')
    expect(rebind).toBe(tracks)

    const oldEnd = endTurn(tracks, 'a', 'turn-1')
    expect(oldEnd).toBe(tracks)
    expect(hasTurn(oldEnd, 'a')).toBe(true)

    const unknownEnd = endTurn(tracks, 'a', null)
    expect(unknownEnd).toBe(tracks)

    const currentEnd = endTurn(tracks, 'a', 'turn-2')
    expect(hasTurn(currentEnd, 'a')).toBe(false)
  })

  it('beginTurn 直接带 turnId 时只接受匹配的阶段更新，既有未带 turnId 的调用保持兼容', () => {
    let tracks = beginTurn({}, 'a', 'turn-9')
    const mismatch = setTurnStage(tracks, 'a', 'thinking', 'turn-8')
    expect(mismatch).toBe(tracks)
    tracks = setTurnStage(tracks, 'a', 'thinking', 'turn-9')
    expect(tracks['a']).toBe('thinking')
    // 旧调用方不传 turnId：维持原有行为
    tracks = setTurnStage(tracks, 'a', 'writing')
    expect(tracks['a']).toBe('writing')
  })
})
