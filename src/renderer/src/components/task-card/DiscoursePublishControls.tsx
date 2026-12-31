import { useEffect, useRef, useState } from 'react'
import type { ExternalEffectOperation, PublishTargetConfig, Task } from '@shared/contracts'

function restrictedReceiptLabel(operation: ExternalEffectOperation): string | null {
  try {
    const receipt = JSON.parse(operation.receiptJson ?? '{}') as {
      authenticatedVerified?: boolean; visibility?: string; externalId?: string; postId?: string
    }
    if (operation.status !== 'submitted' || receipt.authenticatedVerified !== true ||
        receipt.visibility !== 'restricted_or_unavailable') return null
    return `已认证核对提交 · Topic ${receipt.externalId ?? '未知'} · Post ${receipt.postId ?? '未知'}（不计入公开发布）`
  } catch { return null }
}

export function DiscoursePublishControls({
  task,
  approved,
  onChanged
}: {
  task: Task
  approved: boolean
  onChanged: () => void
}) {
  const accountTrackId = task.accountTrackId
  const [target, setTarget] = useState<PublishTargetConfig | null>(null)
  const [loadedAccountId, setLoadedAccountId] = useState<string | null>(null)
  const currentAccount = useRef(accountTrackId)
  const dirtyAccount = useRef<string | null>(null)
  if (currentAccount.current !== accountTrackId) dirtyAccount.current = null
  currentAccount.current = accountTrackId
  const requestVersion = useRef(0)
  const [hasCredential, setHasCredential] = useState(false)
  const [operations, setOperations] = useState<ExternalEffectOperation[]>([])
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const field = 'w-full rounded border border-border bg-input px-2 py-1 text-xs'

  async function refresh() {
    if (!accountTrackId || currentAccount.current !== accountTrackId) return
    const request = ++requestVersion.current
    const [nextTarget, credential, ops] = await Promise.all([
      window.ade.publish.getTarget(accountTrackId),
      window.ade.publish.hasCredential(accountTrackId),
      window.ade.publish.listOperations(task.id)
    ])
    if (request !== requestVersion.current || currentAccount.current !== accountTrackId) return
    // Background task updates must not overwrite unsaved edits with another policy version.
    // The submitted expectedPolicyVersion is then checked atomically by the host.
    if (dirtyAccount.current !== accountTrackId) {
      setTarget(nextTarget)
      setLoadedAccountId(accountTrackId)
    }
    setHasCredential(credential)
    setOperations(ops)
  }

  useEffect(() => {
    void refresh().catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
  }, [accountTrackId, task.id, task.updatedAt])

  if (!accountTrackId) return null
  const targetReady = loadedAccountId === accountTrackId && (!target || target.accountTrackId === accountTrackId)
  const editTarget = targetReady ? target : null

  return (
    <div className="space-y-2 rounded border border-border p-2 text-xs">
      <p className="font-medium">Discourse 受控发布</p>
      <p className="text-fg-subtle">自动发布默认关闭。目标待审未验证前保持 unavailable。API Key 只保存在宿主，不会出现在文章或提示词中。</p>
      <form
        key={`${accountTrackId}:${targetReady ? editTarget?.policyVersion ?? 'new' : 'loading'}`}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
        onChange={() => { if (targetReady) dirtyAccount.current = accountTrackId }}
        onSubmit={(event) => {
          event.preventDefault()
          if (!targetReady || currentAccount.current !== accountTrackId) return
          const form = new FormData(event.currentTarget)
          setBusy(true)
          void window.ade.publish.configureTarget({
            accountTrackId,
            connectorId: 'discourse',
            expectedPolicyVersion: editTarget?.policyVersion ?? null,
            siteId: String(form.get('siteId') ?? ''),
            siteUrl: String(form.get('siteUrl') ?? ''),
            categoryId: String(form.get('categoryId') ?? ''),
            apiUsername: String(form.get('apiUsername') ?? ''),
            dispatchAfterApproval: form.get('dispatchAfterApproval') === 'on'
          }).then(() => {
            if (currentAccount.current === accountTrackId) dirtyAccount.current = null
            return refresh()
          }).then(() => {
            setMessage('目标已保存')
            onChanged()
          }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
            .finally(() => setBusy(false))
        }}
      >
        <fieldset disabled={!targetReady || busy} className="contents">
        <label>站点 ID<input name="siteId" className={field} defaultValue={editTarget?.siteId ?? ''} required /></label>
        <label>站点 URL<input name="siteUrl" className={field} defaultValue={editTarget?.siteUrl ?? 'http://127.0.0.1:8080'} required /></label>
        <label>类目 ID<input name="categoryId" className={field} defaultValue={editTarget?.categoryId ?? ''} required /></label>
        <label>API 用户名<input name="apiUsername" className={field} defaultValue={editTarget?.apiUsername ?? ''} required /></label>
        <label><input name="dispatchAfterApproval" type="checkbox" defaultChecked={editTarget?.dispatchAfterApproval ?? false} /> 审批后由宿主自动发布（仍需批准具体稿件版本）</label>
        <button type="submit" disabled={busy} className="rounded border border-border px-2 py-1">保存目标配置</button>
        </fieldset>
        <button type="button" disabled={busy} className="rounded border border-border px-2 py-1"
          onClick={() => {
            dirtyAccount.current = null
            setLoadedAccountId(null)
            void refresh().catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
          }}>重新加载配置（放弃编辑）</button>
      </form>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          if (!targetReady || currentAccount.current !== accountTrackId) return
          const secret = String(form.get('secret') ?? '')
          setBusy(true)
          void window.ade.publish.setCredential(accountTrackId, secret).then(() => refresh()).then(() => {
            setMessage('凭据已写入宿主，界面不会回显')
          }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
            .finally(() => setBusy(false))
        }}
      >
        <input name="secret" type="password" className={field} placeholder={hasCredential ? '已配置凭据，可覆盖' : 'API Key'} required />
        <button type="submit" disabled={!targetReady || busy} className="rounded border border-border px-2 py-1">保存凭据</button>
      </form>
      {targetReady && target && (
        <p>当前目标：{target.siteUrl} · 类目 {target.categoryId} · 策略 {target.mode} · 待审 {target.targetReviewCapability} · 审批后自动执行 {target.dispatchAfterApproval ? '开启' : '关闭'}</p>
      )}
      <button
        type="button"
        disabled={busy || !approved}
        className="rounded border border-border px-2 py-1"
        onClick={() => {
          setBusy(true)
          void window.ade.publish.execute({ taskId: task.id, actor: 'user' }).then((result) => {
            setMessage(result.record
              ? `已验证发布 ${result.record.platformContentId} ${result.record.publishedUrl ?? ''}`
              : `发布未结算：${result.operation.status}${result.operation.lastError ? `（${result.operation.lastError}）` : ''}`)
            onChanged()
            return refresh()
          }).catch(async (error: unknown) => {
            setMessage(error instanceof Error ? error.message : String(error))
            await refresh().catch(() => undefined)
          })
            .finally(() => setBusy(false))
        }}
      >
        批准后受控发布
      </button>
      {operations.map((operation) => (
        <div key={operation.id} className="rounded border border-border p-2">
          <p>操作 {operation.operationKey.slice(0, 12)} · {operation.status} · 尝试 {operation.attempt}</p>
          {operation.lastError && <p className="text-danger-fg">{operation.lastError}</p>}
          {restrictedReceiptLabel(operation) && <p>{restrictedReceiptLabel(operation)}</p>}
          {(['unknown', 'publishing', 'submitted', 'published', 'rejected', 'failed_before_effect'].includes(operation.status) && task.status !== 'done') && (
            <button
              type="button"
              className="underline"
              disabled={busy}
              onClick={() => {
                setBusy(true)
                void window.ade.publish.reconcile({ operationKey: operation.operationKey, actor: 'user' }).then((result) => {
                  setMessage(`对账结果：${result.operation.status}`)
                  onChanged()
                  return refresh()
                }).catch((error: unknown) => setMessage(error instanceof Error ? error.message : String(error)))
                  .finally(() => setBusy(false))
              }}
            >
              对账
            </button>
          )}
        </div>
      ))}
      {message && <p role="status">{message}</p>}
    </div>
  )
}
