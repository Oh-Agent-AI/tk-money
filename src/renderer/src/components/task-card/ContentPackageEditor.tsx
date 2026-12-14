import { useState, type FormEvent } from 'react'
import type { Asset, ContentPackageType, Task } from '@shared/contracts'

type Props = {
  task: Task
  assets: Asset[]
  onSaved: () => Promise<void>
}

export function ContentPackageEditor({ task, assets, onSaved }: Props) {
  const [type, setType] = useState<ContentPackageType>('text')
  const [picked, setPicked] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const videoOnly = task.taskType === 'content' &&
    (!task.execution || task.execution.executorId === 'video_replication')
  const packageType = videoOnly ? 'short_video' : type
  const options = assets.filter((asset) => asset.projectId === task.projectId &&
    (packageType === 'image_post' ? asset.kind === 'image' || asset.kind === 'product_image' :
      packageType === 'short_video' && asset.kind === 'generated_video' && (!videoOnly || asset.taskId === task.id)))

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setMessage('')
    try {
      await window.ade.tasks.assembleContentPackage({
        taskId: task.id,
        type: packageType,
        body: String(form.get('body') ?? ''),
        assetIds: picked,
        destinationUrl: String(form.get('destination') ?? '').trim() || undefined,
        hashtags: String(form.get('hashtags') ?? '').split(/\s+/).filter(Boolean),
        videoRequirements: packageType === 'short_video' ? {
          width: Number(form.get('width')),
          height: Number(form.get('height')),
          minDurationMs: Math.round(Number(form.get('minSeconds')) * 1000),
          maxDurationMs: Math.round(Number(form.get('maxSeconds')) * 1000)
        } : undefined
      })
      await onSaved()
      setPicked([])
      setMessage('内容包已提交人工验收')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const field = 'w-full rounded border border-border bg-surface px-2 py-1 text-xs text-foreground'
  return (
    <details className="rounded border border-border p-2 text-xs text-foreground">
      <summary className="cursor-pointer">创建内容包版本</summary>
      <form onSubmit={(event) => void save(event)} className="mt-2 space-y-2">
        <fieldset disabled={busy} className="space-y-2">
          <label className="block">
            内容类型
            <select className={field} value={packageType} disabled={videoOnly} onChange={(event) => {
              setType(event.target.value as ContentPackageType)
              setPicked([])
            }}>
              <option value="text">文本</option>
              <option value="image_post">图文</option>
              <option value="short_video">短视频</option>
            </select>
          </label>
          <label className="block">正文<textarea name="body" className={field} required={packageType !== 'short_video'} /></label>
          <label className="block">目标链接（可选）<input name="destination" type="url" className={field} /></label>
          <label className="block">标签（可选，用空格分隔）<input name="hashtags" className={field} /></label>
          {packageType !== 'text' && (
            <>
              <label className="block">
                按发布顺序添加素材
                <select className={field} value="" onChange={(event) => {
                  const id = event.target.value
                  if (id) setPicked(packageType === 'short_video' ? [id] : [...picked, id])
                }}>
                  <option value="" disabled>{options.length ? '选择项目素材' : '项目内暂无符合条件的素材'}</option>
                  {options.filter((asset) => !picked.includes(asset.id)).map((asset) => (
                    <option key={asset.id} value={asset.id}>{asset.outputLabel || asset.filePath.split(/[/\\]/).at(-1)} · v{asset.versionNo}</option>
                  ))}
                </select>
              </label>
              <ol className="list-decimal pl-5">
                {picked.map((id) => {
                  const asset = options.find((item) => item.id === id)
                  return <li key={id}>{asset?.outputLabel || asset?.filePath.split(/[/\\]/).at(-1) || id}{' '}
                    <button type="button" className="underline" onClick={() => setPicked(picked.filter((item) => item !== id))}>移除</button>
                  </li>
                })}
              </ol>
            </>
          )}
          {packageType === 'short_video' && (
            <div className="grid grid-cols-2 gap-2">
              <label>宽度（像素）<input name="width" type="number" min="1" required className={field} /></label>
              <label>高度（像素）<input name="height" type="number" min="1" required className={field} /></label>
              <label>最短时长（秒）<input name="minSeconds" type="number" min="0.001" step="0.001" required className={field} /></label>
              <label>最长时长（秒）<input name="maxSeconds" type="number" min="0.001" step="0.001" required className={field} /></label>
            </div>
          )}
          <button type="submit" className="rounded border border-border px-2 py-1"
            disabled={packageType !== 'text' && picked.length === 0}>
            {busy ? '正在核验素材…' : '生成版本并送审'}
          </button>
        </fieldset>
        {message && <p role="status" className="break-words">{message}</p>}
      </form>
    </details>
  )
}
