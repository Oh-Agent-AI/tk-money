import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { submitRuntimePermissionAnswer } from './permission-answer'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('复审6：RuntimePermissionCard 权限答复 await 真实 Promise 且 answered:false 可见错误', () => {
  it('未决 Promise 不会提前返回成功；answered:false 返回可见错误；answered:true 返回 null', async () => {
    const gate = deferred<{ answered: boolean }>()
    let settled = false
    const pending = submitRuntimePermissionAnswer(async () => gate.promise, 'sess-1', 'req-1', 'opt-allow')
      .then((msg) => {
        settled = true
        return msg
      })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    gate.resolve({ answered: false })
    const msg = await pending
    expect(msg).toContain('权限答复未生效')

    expect(await submitRuntimePermissionAnswer(async () => ({ answered: true }), 's', 2, 'ok')).toBeNull()
    expect(await submitRuntimePermissionAnswer(async () => false, 's', 3, null)).not.toBeNull()
    expect(
      await submitRuntimePermissionAnswer(async () => {
        throw new Error('授权已撤销，拒绝批准')
      }, 's', 4, 'ok')
    ).toBe('授权已撤销，拒绝批准')

    const source = readFileSync(join(__dirname, 'RuntimePermissionCard.tsx'), 'utf8')
    expect(source).toContain('await submitRuntimePermissionAnswer')
    expect(source).toContain('data-testid="runtime-permission-error"')
  })
})
