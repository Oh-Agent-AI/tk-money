import { useState, type FormEvent } from 'react'
import type { Task } from '@shared/contracts'

type Props = {
  task: Task
  onSaved: () => Promise<void>
}

export function ArticlePackageEditor({ task, onSaved }: Props) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const field = 'w-full rounded border border-border bg-surface px-2 py-1 text-xs text-foreground'

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setMessage('')
    try {
      const sourceUrl = String(form.get('sourceUrl') ?? '').trim()
      const sourceHash = String(form.get('sourceHash') ?? '').trim().toLowerCase()
      await window.ade.tasks.assembleArticlePackage({
        taskId: task.id,
        title: String(form.get('title') ?? '').trim() || task.title,
        summary: String(form.get('summary') ?? ''),
        bodyMarkdown: String(form.get('body') ?? ''),
        categoryKey: String(form.get('categoryKey') ?? '').trim(),
        tags: String(form.get('tags') ?? '').split(/\s+/).filter(Boolean),
        locale: String(form.get('locale') ?? 'zh-CN').trim() || 'zh-CN',
        jurisdictions: String(form.get('jurisdictions') ?? '').split(/\s+/).filter(Boolean),
        sources: [{
          sourceId: String(form.get('sourceId') ?? 'src-1').trim() || 'src-1',
          canonicalUrl: sourceUrl,
          retrievedAt: new Date().toISOString(),
          evidenceHash: sourceHash,
          permission: (String(form.get('permission') ?? 'public_authorized') as 'public_authorized' | 'licensed' | 'own')
        }],
        attribution: {
          authorId: String(form.get('authorId') ?? 'editorial').trim() || 'editorial',
          editorialDisclosure: String(form.get('disclosure') ?? '').trim()
        }
      })
      await onSaved()
      setMessage('文章新版本已提交人工验收；旧发布审批已失效')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <details className="rounded border border-border p-2 text-xs text-foreground">
      <summary className="cursor-pointer">创建文章版本（换版后须重新审核）</summary>
      <form onSubmit={(event) => void save(event)} className="mt-2 space-y-2">
        <fieldset disabled={busy} className="space-y-2">
          <label className="block">标题<input name="title" className={field} defaultValue={task.title} /></label>
          <label className="block">摘要<textarea name="summary" className={field} required /></label>
          <label className="block">正文 Markdown<textarea name="body" className={field} required rows={8} /></label>
          <label className="block">类目键<input name="categoryKey" className={field} required /></label>
          <label className="block">标签（空格分隔）<input name="tags" className={field} /></label>
          <label className="block">语言<input name="locale" className={field} defaultValue="zh-CN" /></label>
          <label className="block">适用地区（空格分隔）<input name="jurisdictions" className={field} /></label>
          <label className="block">来源 URL<input name="sourceUrl" type="url" className={field} required /></label>
          <label className="block">来源证据哈希（sha256）<input name="sourceHash" className={field} required pattern="[a-fA-F0-9]{64}" /></label>
          <label className="block">
            来源许可
            <select name="permission" className={field} defaultValue="public_authorized">
              <option value="public_authorized">公开授权</option>
              <option value="licensed">许可使用</option>
              <option value="own">自有</option>
            </select>
          </label>
          <label className="block">作者标识<input name="authorId" className={field} defaultValue="editorial" /></label>
          <label className="block">编辑声明<textarea name="disclosure" className={field} required /></label>
          <button type="submit" className="rounded border border-border px-2 py-1">
            {busy ? '正在保存文章版本…' : '生成文章版本并送审'}
          </button>
        </fieldset>
        {message && <p role="status" className="break-words">{message}</p>}
      </form>
    </details>
  )
}
