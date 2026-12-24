import { describe, expect, it } from 'vitest'
import {
  filterMentionCandidates,
  insertMentionToken,
  readActiveMentionQuery
} from './mention-query'

describe('mention query helpers', () => {
  it('reads the @ query at the cursor and ignores emails or finished tokens', () => {
    expect(readActiveMentionQuery('@')).toEqual({ start: 0, query: '' })
    expect(readActiveMentionQuery('请 @研')).toEqual({ start: 2, query: '研' })
    expect(readActiveMentionQuery('请 @研究员 看一下', 6)).toEqual({ start: 2, query: '研究员' })
    expect(readActiveMentionQuery('a@b.com')).toBeNull()
    expect(readActiveMentionQuery('@研究员 后续')).toBeNull()
  })

  it('filters candidates by the text after @', () => {
    const candidates = [
      { displayName: '项目管家', shortId: 'mgr' },
      { displayName: '研究员小李', shortId: 'a1' },
      { displayName: '投手阿策', shortId: 'a2' }
    ]
    expect(filterMentionCandidates(candidates, '研').map((item) => item.displayName)).toEqual(['研究员小李'])
    expect(filterMentionCandidates(candidates, '').map((item) => item.displayName)).toEqual([
      '项目管家',
      '研究员小李',
      '投手阿策'
    ])
  })

  it('replaces the active @ token with the chosen name', () => {
    expect(insertMentionToken('请 @研', 2, 4, '研究员小李')).toEqual({
      text: '请 @研究员小李 ',
      cursor: 9
    })
  })
})
