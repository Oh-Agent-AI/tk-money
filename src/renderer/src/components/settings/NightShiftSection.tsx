import {useEffect,useState} from 'react'
import type {NightShiftPlan,NightShiftView} from '@shared/night-shift'

const field='rounded-md border border-border bg-input px-2 py-1.5 text-xs w-full'
const button='rounded-md border border-border bg-surface px-3 py-1.5 text-xs disabled:opacity-50'
export function NightShiftSection({projectId}:{projectId:string}){
  const [view,setView]=useState<NightShiftView|null>(null)
  const [draft,setDraft]=useState<NightShiftPlan|null>(null)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [confirmed,setConfirmed]=useState(false)
  const [preview,setPreview]=useState(false)
  const load=()=>window.ade.projects.getNightShift(projectId)
  useEffect(()=>{
    let current=true
    setView(null);setDraft(null);setError('');setConfirmed(false);setPreview(false)
    load().then(v=>{if(current){setView(v);setDraft(v.plan)}}).catch(e=>{if(current)setError(String(e))})
    return()=>{current=false}
  },[projectId])
  if(!view||!draft||view.projectId!==projectId)return <section className="rounded-xl border border-border bg-card p-4 text-xs" data-testid="night-shift-section"><h2 className="font-medium">项目经营 · Night Shift</h2><p>{error||'读取中…'}</p></section>
  const patch=(p:Partial<NightShiftPlan>)=>{setDraft({...draft,...p});setConfirmed(false);setPreview(false)}
  const save=async()=>{
    setBusy(true);setError('')
    try{
      const {revision,...plan}=draft
      const updated=await window.ade.projects.saveNightShift({projectId,expectedRevision:revision,plan})
      if(updated.projectId===projectId){setView(updated);setDraft(updated.plan);setConfirmed(false);setPreview(false)}
    }catch(e){setError(String(e))}finally{setBusy(false)}
  }
  const refresh=async()=>{setBusy(true);try{const result=await load();setView(result);setError('')}catch(e){setError(String(e))}finally{setBusy(false)}}
  const r=view.report
  return <section className="rounded-xl border border-border bg-card p-4 space-y-3 text-xs" data-testid="night-shift-section">
    <div className="flex justify-between items-center"><h2 className="text-sm font-semibold">项目经营 · Night Shift</h2><span>{view.plan.enabled?'定时经营已启用':'定时经营未启用'}</span></div>
    <p className="text-fg-muted">夜间仅派发已批准并固定的 Workflow 任务；不自动生成任务、不自动签收或发布。启用后普通自动派工和 Manager 自动事件暂存。曾启用后停用将保持停止；明确切回手动才恢复普通调度。未启用过的草稿不改变现有调度。</p>
    <fieldset disabled={busy} className="space-y-3">
      <div className="grid grid-cols-2 gap-2">
        <label>模式<select aria-label="经营模式" value={draft.mode} className={field} onChange={e=>patch({mode:e.target.value as NightShiftPlan['mode'],enabled:false})}><option value="manual">手动经营（不启动夜班）</option><option value="scheduled">定时经营</option></select></label>
        <label>时区（IANA）<input aria-label="经营时区" className={field} value={draft.timezone} onChange={e=>patch({timezone:e.target.value})}/></label>
        <label>开始时间<input type="time" aria-label="经营开始" className={field} value={draft.startLocal} onChange={e=>patch({startLocal:e.target.value})}/></label>
        <label>结束时间<input type="time" aria-label="经营结束" className={field} value={draft.endLocal} onChange={e=>patch({endLocal:e.target.value})}/></label>
        <label>晨报时间<input type="time" aria-label="晨报时间" className={field} value={draft.reportLocal} onChange={e=>patch({reportLocal:e.target.value})}/></label>
        <label>最大派发窗口（分钟）<input type="number" min="1" max="1440" className={field} value={draft.maxAdmissionMinutes} onChange={e=>patch({maxAdmissionMinutes:Number(e.target.value)})}/></label>
        <label>签收任务目标（不是文章数）<input type="number" min="1" max="500" className={field} value={draft.targetAcceptedTasks} onChange={e=>patch({targetAcceptedTasks:Number(e.target.value)})}/></label>
        <label>每周期任务/尝试总上限<input type="number" min="1" max="500" className={field} value={draft.maxTasks} onChange={e=>patch({maxTasks:Number(e.target.value)})}/></label>
        <label>工作流并发上限<input type="number" min="1" max="2" className={field} value={draft.maxConcurrent} onChange={e=>patch({maxConcurrent:Number(e.target.value)})}/></label>
        <label>每张任务自动尝试<input readOnly value="1（不自动重试）" className={field}/></label>
      </div>
      <label className="block">现有经营目标<select className={field} value={draft.objectiveId} onChange={e=>patch({objectiveId:e.target.value,taskIds:[]})}><option value="">请选择目标</option>{view.objectives.map(o=><option key={o.id} value={o.id}>{o.title}</option>)}</select></label>
      <div className="rounded-md border border-border p-2 space-y-2 max-h-40 overflow-auto">
        <p>固定任务范围（仅本项目已批准、非演示的内容/研究/通用工作流）</p>
        {view.candidates.filter(t=>t.objectiveId===draft.objectiveId).map(t=><label key={t.id} className="flex gap-2"><input type="checkbox" checked={draft.taskIds.includes(t.id)} onChange={e=>patch({taskIds:e.target.checked?[...draft.taskIds,t.id]:draft.taskIds.filter(id=>id!==t.id)})}/>{t.title}</label>)}
        {!view.candidates.some(t=>t.objectiveId===draft.objectiveId)&&<p className="text-fg-muted">暂无符合条件的任务；不会自动创建新任务。</p>}
        <p>已选择 {draft.taskIds.length} 项</p>
      </div>
      <label className="flex gap-2 items-center"><input type="checkbox" checked={draft.enabled} disabled={draft.mode!=='scheduled'} onChange={e=>patch({enabled:e.target.checked})}/>明确启用真实定时经营（默认关闭）</label>
      {draft.enabled&&<label className="flex gap-2 items-center text-warning-fg"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我确认仅按上述固定范围派工，并暂停原自动调度。</label>}
      <div className="flex gap-2 flex-wrap">
        <button className={button} type="button" disabled={draft.enabled&&!confirmed} onClick={()=>void save()}>保存计划</button>
        <button className={button} type="button" onClick={()=>setPreview(true)}>模拟预览（不执行）</button>
        <button className={button} type="button" onClick={()=>void refresh()}>刷新状态</button>
        {view.plan.enabled&&<button className={button} type="button" onClick={()=>patch({enabled:false})}>停止新派发（再保存）</button>}
      </div>
    </fieldset>
    {error&&<p role="alert" className="text-danger-fg break-words">{error}</p>}
    {preview&&<div data-testid="night-shift-preview" className="border border-border rounded-md p-2"><strong>模拟 · 未派工</strong><p>{draft.timezone} {draft.startLocal}–{draft.endLocal}，晨报 {draft.reportLocal}；最多 {draft.maxTasks} 次派发，并发 {draft.maxConcurrent}；固定 {draft.taskIds.length} 个任务。无启动、无验收、无发布。</p></div>}
    <div className="border-t border-border pt-3 space-y-1">
      <p className="font-medium">真实经营状态</p><p>{view.status} · {view.plan.holdAutomatic?"定时模式接管普通自动调度":"未接管普通自动调度"} · 当前已保存并且可派发 {view.eligible} 项</p><p>本地周期 {view.window.cycleId} · {view.window.startAt} — {view.window.endAt}</p>
      <p className="text-fg-muted">费用：未记录（沿用已有费用授权；这里不是硬预算）。截止只停止新派工，不强杀在途任务。持续经营未实现。</p>
      {r?<div data-testid="night-shift-report"><p>周期 {r.cycleId} · {r.phase} · {r.generatedAt?'已生成晨报':'实时账本'}</p><p>已认领 {r.reserved} · 已签收 {r.accepted} · 待处理 {r.pending} · 失败 {r.failed} · 未知 {r.unknown} · 原生发布记录 {r.published}</p><p>{r.reason}</p></div>:<p>暂无真实经营周期和晨报；不会用模拟结果填充。</p>}
    </div>
  </section>
}
