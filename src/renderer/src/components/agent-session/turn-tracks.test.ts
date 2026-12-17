import { describe, expect, it } from 'vitest'
import {
  beginPending,
  beginTurn,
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
