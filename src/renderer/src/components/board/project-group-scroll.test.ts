import { afterEach, describe, expect, it } from 'vitest'
import { computeGroupListScrollRestore } from './project-group-scroll'
import { useUiShellStore } from '@renderer/store/useUiShellStore'

afterEach(() => {
  useUiShellStore.getState().resetForTests()
})

describe('复审7（U17）：冷缓存群信息列表恢复滚动位置', () => {
  it('冷缓存成员列表为空时保留待恢复位置不置零，列表与高度到位后恢复 320px', () => {
    expect(computeGroupListScrollRestore({
      savedTop: 320,
      listItemCount: 0,
      loading: true,
      scrollHeight: 0,
      clientHeight: 600,
      alreadyRestored: false
    })).toEqual({ appliedTop: null, done: false })

    expect(computeGroupListScrollRestore({
      savedTop: 320,
      listItemCount: 30,
      loading: false,
      scrollHeight: 2400,
      clientHeight: 600,
      alreadyRestored: false
    })).toEqual({ appliedTop: 320, done: true })
  })

  it('部分数据尚在加载且高度不足以容纳目标位置时继续等待，加载完成后再收敛', () => {
    const partial = computeGroupListScrollRestore({
      savedTop: 900,
      listItemCount: 5,
      loading: true,
      scrollHeight: 500,
      clientHeight: 600,
      alreadyRestored: false
    })
    expect(partial.done).toBe(false)

    const done = computeGroupListScrollRestore({
      savedTop: 900,
      listItemCount: 30,
      loading: false,
      scrollHeight: 2000,
      clientHeight: 600,
      alreadyRestored: false
    })
    expect(done).toEqual({ appliedTop: 900, done: true })
  })

  it('真实导航 store：群信息 -> 成员资料 -> 返回群信息全程保留滚动位置且 Tab 不消失', () => {
    const shell = useUiShellStore.getState()
    shell.openGroupInspector('p1')
    shell.setGroupInspectorScrollTop(280)
    useUiShellStore.getState().openMemberInspector('p1', 'm-mgr', { returnToGroup: true })
    expect(useUiShellStore.getState().rightPanelTab).toBe('group')
    expect(useUiShellStore.getState().groupInspector?.groupListScrollTop).toBe(280)
    useUiShellStore.getState().backToGroupInfo()
    const state = useUiShellStore.getState()
    expect(state.rightPanelTab).toBe('group')
    expect(state.groupInspector?.memberId).toBeNull()
    expect(state.groupInspector?.groupListScrollTop).toBe(280)
  })
})
