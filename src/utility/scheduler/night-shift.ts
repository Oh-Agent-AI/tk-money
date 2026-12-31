import { createHash, randomUUID } from 'node:crypto'
import type { Task } from '../../shared/contracts'
import { DEFAULT_NIGHT_SHIFT, type NightShiftPlan, type NightShiftReport, type NightShiftSaveInput, type NightShiftView, type NightShiftWindow } from '../../shared/night-shift'
import { dependencySatisfied, sortByExecutionOrder } from '../bot/task-selection'
import { findConfirmedPlanForTask } from '../db/manager-state'
import { getManagerSettings } from '../db/manager-policy'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { isTaskExecutionPaused } from '../db/member-execution-pause-query'
import { getLatestTaskExecutionAuthorization, isTaskAuthorizedForManagerDispatch, taskProposalDigest } from '../db/task-execution-authorizations'
import { latestWorkflowReviewDecision, workflowAcceptanceRejectionReason } from '../db/task-lifecycle'
import { withTransaction } from '../db/store-shared'
import type { AdeStore } from '../db/store'
import { workflowCapacity } from '../executor/workflow-capacity'
import type { WorkflowStartOutcome } from '../executor/workflow-start'
import { isValidTimezone, localDateAt, previewNextRun } from './preview-next-run'

type Pin = { id: string; digest: string }
type PlanRow = { revision: number; plan_json: string; pinned_json: string }
type Cycle = { project_id:string; cycle_id:string; epoch:number; plan_json:string; start_at:string; cutoff_at:string; report_at:string; phase:NightShiftReport['phase']; reason:string|null; generated_at:string|null; report_json:string|null }
type Admission = { task_id:string; status:'reserved'|'registered'|'rejected'|'unknown'; run_id:string|null; created_at:string; reason:string|null }
type PlanRecord = { plan:NightShiftPlan; pins:Pin[] }

const iso = (ms:number) => new Date(ms).toISOString()
const minutes = (s:string) => Number(s.slice(0,2))*60+Number(s.slice(3))
const localTime = (s:unknown):s is string => typeof s==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s)
const day = (d:string,delta:number) => iso(Date.parse(d+'T00:00:00Z')+delta*86400000).slice(0,10)
function slot(date:string,time:string,tz:string):number {
  const value=previewNextRun({timezone:tz,trigger:{kind:'once',localDateTime:date+'T'+time}}, Date.parse(date+'T00:00:00Z')-2*86400000)
  if(!value) throw new Error('无法解析本地计划时间')
  return Date.parse(value.at)
}
export function nightShiftWindow(plan:NightShiftPlan,now:number):NightShiftWindow {
  if(!Number.isFinite(now)) throw new Error('无效时间')
  const today=localDateAt(now,plan.timezone)
  const crosses=minutes(plan.endLocal)<minutes(plan.startLocal)
  // Select the current/latest nightly occurrence; never catch up missed old windows.
  const startDate=now>=slot(today,plan.startLocal,plan.timezone)?today:day(today,-1)
  const endDate=day(startDate,crosses?1:0)
  const start=slot(startDate,plan.startLocal,plan.timezone)
  const end=slot(endDate,plan.endLocal,plan.timezone)
  const report=slot(endDate,plan.reportLocal,plan.timezone)
  return {cycleId:startDate,startAt:iso(start),endAt:iso(end),reportAt:iso(report)}
}
function readPlan(store:AdeStore,projectId:string):PlanRecord {
  if(!store.getProject(projectId)) throw new Error('项目不存在')
  const row=store.db.prepare('SELECT revision,plan_json,pinned_json FROM night_shift_plans WHERE project_id=?').get(projectId) as PlanRow|undefined
  if(!row) return {plan:{...DEFAULT_NIGHT_SHIFT,taskIds:[]},pins:[]}
  return {plan:{...JSON.parse(row.plan_json),revision:row.revision},pins:JSON.parse(row.pinned_json)}
}
export function nightShiftOwnsAutomaticDispatch(store:AdeStore,projectId:string):boolean {
  const {plan}=readPlan(store,projectId)
  return plan.mode==='scheduled' && (plan.enabled || plan.holdAutomatic===true)
}
export function nightShiftTaskDigest(store:AdeStore,task:Task):string {
  const auth=getLatestTaskExecutionAuthorization(store,task.projectId,task.id)
  const confirmation=findConfirmedPlanForTask(store,task.projectId,task.id)
  return createHash('sha256').update(JSON.stringify({
    proposal:taskProposalDigest(task),goals:task.contributesTo,inputRefs:task.inputRefs,
    dependencies:store.listTaskDependencies(task.id).map(d=>[d.upstreamTaskId,d.ordinal,d.sourceMask]),
    authorization:auth?[auth.id,auth.expectedVersion,auth.status,auth.proposalHash]:null,
    confirmation:confirmation??null
  })).digest('hex')
}
function candidate(store:AdeStore,task:Task,objectiveId:string):boolean {
  return !task.isDemo && task.objectiveId===objectiveId && (task.taskType==='research'||task.taskType==='content'||task.taskType==='general')
    && !task.executionContractError && task.execution?.executorId==='workflow_kit'
    && isTaskAuthorizedForManagerDispatch(store,task.projectId,task)
}
function objectives(store:AdeStore,projectId:string):{id:string;title:string}[] {
  return store.db.prepare("SELECT id,title FROM objectives WHERE project_id=? AND status='active' ORDER BY created_at").all(projectId) as {id:string;title:string}[]
}
export function validateNightShiftPlan(plan:Omit<NightShiftPlan,'revision'>):void {
  if(!plan||typeof plan.enabled!=='boolean'||!['manual','scheduled'].includes(plan.mode))throw new Error('无效经营模式；持续经营尚未支持')
  if(typeof plan.timezone!=='string'||!isValidTimezone(plan.timezone))throw new Error('请输入有效 IANA 时区')
  if(!localTime(plan.startLocal)||!localTime(plan.endLocal)||!localTime(plan.reportLocal)||plan.startLocal===plan.endLocal||minutes(plan.reportLocal)<minutes(plan.endLocal)
    ||(minutes(plan.endLocal)<minutes(plan.startLocal)&&minutes(plan.reportLocal)>=minutes(plan.startLocal)))throw new Error('经营窗口或晨报时间无效')
  for(const [n,min,max] of [[plan.maxTasks,1,500],[plan.maxConcurrent,1,2],[plan.targetAcceptedTasks,1,500],[plan.maxAdmissionMinutes,1,1440]]) {
    if(!Number.isInteger(n)||n<min||n>max)throw new Error('经营上限必须为有效整数')
  }
  if(plan.maxAttemptsPerTask!==1)throw new Error('MVP 每张任务仅允许 1 次自动尝试')
  if(typeof plan.objectiveId!=='string'||!Array.isArray(plan.taskIds)||plan.taskIds.length>500||new Set(plan.taskIds).size!==plan.taskIds.length||plan.taskIds.some(id=>typeof id!=='string'))throw new Error('任务范围无效')
  if(plan.enabled&&(plan.mode!=='scheduled'||!plan.objectiveId||!plan.taskIds.length))throw new Error('启用定时经营需要明确目标及已批准任务')
}
function cycle(store:AdeStore,projectId:string,cycleId?:string):Cycle|null {
  return (cycleId?store.db.prepare('SELECT * FROM night_shift_cycles WHERE project_id=? AND cycle_id=?').get(projectId,cycleId):store.db.prepare('SELECT * FROM night_shift_cycles WHERE project_id=? ORDER BY start_at DESC LIMIT 1').get(projectId)) as Cycle|undefined ?? null
}
export function saveNightShiftPlan(store:AdeStore,input:NightShiftSaveInput,now=Date.now()):NightShiftView {
  validateNightShiftPlan(input.plan)
  return withTransaction(store,()=>{
    const existing=readPlan(store,input.projectId), p=input.plan
    if(existing.plan.revision!==input.expectedRevision)throw new Error('经营计划已改变，请刷新后重试')
    const active=cycle(store,input.projectId)
    if(active?.phase==='running'&&p.enabled)throw new Error('本周期计划已冻结；先停用，本周期不补跑')
    // Never allow a revised timezone/window to create a second cycle inside a previous cycle.
    if(p.enabled&&active&&Date.parse(active.report_at)>now)throw new Error('现有经营周期仍未到晨报时间，不允许重新启用')
    if(p.enabled&&(store.listTasks(input.projectId).some(t=>t.status==='running'||getTaskUnresolvedStopBlockReason(store,t))||store.db.prepare("SELECT 1 FROM manager_events WHERE project_id=? AND status='processing'").get(input.projectId)))throw new Error('项目仍有运行或未核实停止，请先安全结算')
    if(p.enabled&&!getManagerSettings(store,input.projectId).enabled)throw new Error('请先启用 Manager')
    if(p.enabled&&p.objectiveId&&!objectives(store,input.projectId).some(o=>o.id===p.objectiveId))throw new Error('请选择本项目有效目标')
    const pins:Pin[]=!p.enabled?[]:p.taskIds.map(id=>{
      const task=store.getTask(id)
      if(!task||task.projectId!==input.projectId||!candidate(store,task,p.objectiveId))throw new Error('只能选择本项目已确认、非演示的工作流任务')
      return {id,digest:nightShiftTaskDigest(store,task)}
    })
    const revision=existing.plan.revision+1
    const plan:NightShiftPlan={revision,enabled:p.enabled,holdAutomatic:p.mode==='scheduled'&&(p.enabled||existing.plan.holdAutomatic===true),mode:p.mode,timezone:p.timezone,startLocal:p.startLocal,endLocal:p.endLocal,reportLocal:p.reportLocal,objectiveId:p.objectiveId,targetAcceptedTasks:p.targetAcceptedTasks,maxTasks:p.maxTasks,maxConcurrent:p.maxConcurrent,maxAttemptsPerTask:1,maxAdmissionMinutes:p.maxAdmissionMinutes,taskIds:[...p.taskIds]}
    store.db.prepare(`INSERT INTO night_shift_plans VALUES(?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision,plan_json=excluded.plan_json,pinned_json=excluded.pinned_json,updated_at=excluded.updated_at`).run(input.projectId,revision,JSON.stringify(plan),JSON.stringify(pins),iso(now))
    if(!p.enabled)store.db.prepare("UPDATE night_shift_cycles SET phase='stopped',reason='用户停用：停止新派发，保留执行与对账' WHERE project_id=? AND phase='running'").run(input.projectId)
    store.recordAudit({projectId:input.projectId,actor:'user',action:'night_shift.plan_saved',decision:'allowed',metadataJson:JSON.stringify({revision,enabled:p.enabled,mode:p.mode})})
    return getNightShiftView(store,input.projectId,now)
  })
}
function admissions(store:AdeStore,c:Cycle):Admission[] {
  return store.db.prepare('SELECT task_id,status,run_id,created_at,reason FROM night_shift_admissions WHERE project_id=? AND cycle_id=? ORDER BY created_at,task_id').all(c.project_id,c.cycle_id) as Admission[]
}
function summarize(store:AdeStore,c:Cycle,now=Date.now()):NightShiftReport {
  const entries=admissions(store,c)
  const report:NightShiftReport={cycleId:c.cycle_id,phase:c.phase,startAt:c.start_at,cutoffAt:c.cutoff_at,reportAt:c.report_at,generatedAt:c.generated_at,reason:c.reason,reserved:entries.length,accepted:0,pending:0,failed:0,unknown:0,published:0,measuredCostUsd:null}
  for(const a of entries){
    const task=store.getTask(a.task_id)
    if(!task||task.projectId!==c.project_id||a.status==='reserved'||a.status==='unknown'){report.unknown++;continue}
    if(a.status==='rejected'){report.failed++;continue}
    const start=store.db.prepare('SELECT 1 FROM workflow_task_starts WHERE project_id=? AND task_id=? AND run_id=? AND state=?').get(c.project_id,a.task_id,a.run_id,'registered')
    if(!start||getTaskUnresolvedStopBlockReason(store,task)){report.unknown++;continue}
    const runs=store.listWorkflowRuns({taskId:task.id})
    const review=latestWorkflowReviewDecision(store,task.id)
    if(!task.isDemo&&task.status==='done'&&runs.at(-1)?.id===a.run_id&&review?.decision==='approved'&&review.decidedAt>=a.created_at&&!workflowAcceptanceRejectionReason(store,task)){report.accepted++}
    else if(task.status==='failed'||task.status==='cancelled'||review?.decision==='rejected')report.failed++
    else report.pending++
  }
  // Separate native publication records of this project in the overnight reporting window, never inferred from task status.
  report.published=Number((store.db.prepare('SELECT COUNT(*) AS n FROM publish_records WHERE project_id=? AND published_at>=? AND published_at<?').get(c.project_id,c.start_at,iso(Math.min(now,Date.parse(c.report_at)))) as {n:number}).n)
  return report
}
function eligibleTasks(store:AdeStore,projectId:string,record:PlanRecord):Task[] {
  const byId=new Map(record.pins.map(p=>[p.id,p.digest]))
  return sortByExecutionOrder(store.listTasks(projectId).filter(t=>byId.get(t.id)===nightShiftTaskDigest(store,t)&&t.status==='todo'&&candidate(store,t,record.plan.objectiveId)
    && !isTaskExecutionPaused(store,t)&&!getTaskUnresolvedStopBlockReason(store,t)&&dependencySatisfied(store,t)
    // No automatic retry, even on a later night. A prior unknown requires user reconciliation.
    && !store.db.prepare('SELECT 1 FROM night_shift_admissions WHERE project_id=? AND task_id=?').get(projectId,t.id)
    && !store.db.prepare('SELECT 1 FROM workflow_task_starts WHERE project_id=? AND task_id=?').get(projectId,t.id)))
}
export function getNightShiftView(store:AdeStore,projectId:string,now=Date.now()):NightShiftView {
  const record=readPlan(store,projectId),plan=record.plan,w=nightShiftWindow(plan,now),c=cycle(store,projectId)
  const candidateList=store.listTasks(projectId).filter(t=>typeof t.objectiveId==='string'&&((candidate(store,t,t.objectiveId)&&t.status==='todo')||plan.taskIds.includes(t.id))).map(t=>({id:t.id,title:t.title+(t.status==='todo'?'':'（'+t.status+'）'),objectiveId:t.objectiveId!}))
  return {projectId,plan,window:w,candidates:candidateList,objectives:objectives(store,projectId),eligible:eligibleTasks(store,projectId,record).length,
    status:!plan.enabled?'disabled':plan.mode==='manual'?'manual':now<Date.parse(w.endAt)&&now>=Date.parse(w.startAt)?'window_open':'outside_window',
    report:c?(c.report_json?JSON.parse(c.report_json):summarize(store,c,now)):null}
}
function closeIfDue(store:AdeStore,c:Cycle,now:number):Cycle {
  if(c.phase==='running'&&now>=Date.parse(c.cutoff_at)){
    store.db.prepare("UPDATE night_shift_cycles SET phase='closed',reason='到达派发截止，不启动新任务' WHERE project_id=? AND cycle_id=? AND phase='running'").run(c.project_id,c.cycle_id)
  }
  return cycle(store,c.project_id,c.cycle_id)!
}
function finalizeReports(store:AdeStore,projectId:string,now:number):void {
  withTransaction(store,()=>{
  // Expired reservation is uncertain, never recycled or reissued.
  store.db.prepare("UPDATE night_shift_admissions SET status='unknown',reason='启动租约过期，人工对账' WHERE project_id=? AND status='reserved' AND lease_until<=?").run(projectId,iso(now))
  const all=store.db.prepare("SELECT * FROM night_shift_cycles WHERE project_id=? AND generated_at IS NULL").all(projectId) as Cycle[]
  for(const row of all){
    const c=closeIfDue(store,row,now)
    if(now<Date.parse(c.report_at))continue
    const report={...summarize(store,c,now),generatedAt:iso(now)}
    const saved=store.db.prepare('UPDATE night_shift_cycles SET report_json=?,generated_at=? WHERE project_id=? AND cycle_id=? AND generated_at IS NULL').run(JSON.stringify(report),iso(now),projectId,c.cycle_id)
    if(saved.changes!==1)continue
    // Durable local receipt/outbox contract only; no external delivery.
    store.recordAudit({projectId,actor:'scheduler',action:'night_shift.report_ready',decision:'allowed',metadataJson:JSON.stringify(report)})
  }
  })
}
export interface NightShiftHost {
  start: (taskId:string, beforeClaim?:()=>void)=>WorkflowStartOutcome
  clock?:()=>number
  /** Existing runtime/stop/host health; no model call. */
  health: (projectId:string)=>string|null
}
/** One bounded synchronous admission per existing scheduler wake. No new task creation. */
export function tickNightShift(store:AdeStore,projectId:string,host:NightShiftHost,now=Date.now()):NightShiftView {
  const at=iso(now)
  finalizeReports(store,projectId,now)
  const record=readPlan(store,projectId),p=record.plan,w=nightShiftWindow(p,now)
  if(!p.enabled||p.mode!=='scheduled'||now<Date.parse(w.startAt)||now>=Date.parse(w.endAt))return getNightShiftView(store,projectId,now)
  let reservation:{id:string;taskId:string;epoch:number;cycleId:string}|null=null
  withTransaction(store,()=>{
    const fresh=readPlan(store,projectId)
    if(fresh.plan.revision!==p.revision)return
    const cutoff=iso(Math.min(Date.parse(w.endAt),Date.parse(w.startAt)+p.maxAdmissionMinutes*60000))
    const prior=cycle(store,projectId)
    if(prior&&prior.cycle_id!==w.cycleId&&Date.parse(prior.report_at)>now)return
    store.db.prepare(`INSERT OR IGNORE INTO night_shift_cycles(project_id,cycle_id,epoch,plan_json,start_at,cutoff_at,report_at,phase)VALUES(?,?,?,?,?,?,?,'running')`).run(projectId,w.cycleId,p.revision,JSON.stringify(p),w.startAt,cutoff,w.reportAt)
    const c=closeIfDue(store,cycle(store,projectId,w.cycleId)!,now)
    if(c.phase!=='running'||c.epoch!==p.revision)return
    const r=summarize(store,c,now)
    const close=(reason:string)=>store.db.prepare("UPDATE night_shift_cycles SET phase='closed',reason=? WHERE project_id=? AND cycle_id=? AND phase='running'").run(reason,projectId,c.cycle_id)
    if(r.accepted>=p.targetAcceptedTasks){close('已达真实任务签收目标');return}
    if(r.reserved>=p.maxTasks){close('已达周期派发/尝试上限');return}
    // Unknown outcomes remain occupied even across prior cycles; do not try around them.
    const freshReservation=Boolean(store.db.prepare("SELECT 1 FROM night_shift_admissions WHERE project_id=? AND status='reserved'").get(projectId))
    if(freshReservation)return
    const unknown=Number((store.db.prepare("SELECT COUNT(*) AS n FROM night_shift_admissions WHERE project_id=? AND status='unknown'").get(projectId) as {n:number}).n)
    if(unknown||r.unknown){close('存在未核实启动结果，需人工对账');return}
    if(!objectives(store,projectId).some(o=>o.id===p.objectiveId)||!getManagerSettings(store,projectId).enabled||store.getBotState(projectId)?.paused||store.listTasks(projectId).some(t=>getTaskUnresolvedStopBlockReason(store,t))||host.health(projectId)){close('项目/宿主健康或授权不满足，需人工处理');return}
    const cap=workflowCapacity(store,projectId)
    const globalUnknown=Number((store.db.prepare("SELECT COUNT(*) AS n FROM night_shift_admissions WHERE status IN ('reserved','unknown')").get() as {n:number}).n)
    if(!cap.available||cap.projectOccupied+unknown>=p.maxConcurrent||cap.deviceOccupied+globalUnknown>=cap.deviceLimit)return
    // Pending deliveries reserve the target deficit, even when they are parked for review.
    if(r.accepted+r.pending+r.unknown>=p.targetAcceptedTasks)return
    const task=eligibleTasks(store,projectId,record)[0]
    if(!task)return
    const leaseId=randomUUID()
    const inserted=store.db.prepare("INSERT OR IGNORE INTO night_shift_admissions(project_id,cycle_id,task_id,lease_id,lease_until,task_digest,status,created_at)VALUES(?,?,?,?,?,?,'reserved',?)").run(projectId,w.cycleId,task.id,leaseId,iso(now+60000),nightShiftTaskDigest(store,task),at)
    if(inserted.changes===1)reservation={id:leaseId,taskId:task.id,epoch:c.epoch,cycleId:c.cycle_id}
  })
  const claim=reservation as {id:string;taskId:string;epoch:number;cycleId:string}|null
  if(!claim)return getNightShiftView(store,projectId,now)
  try{
    const current=readPlan(store,projectId),c=cycle(store,projectId,claim.cycleId),task=store.getTask(claim.taskId)
    const stillPinned=task&&task.projectId===projectId&&current.pins.some(pin=>pin.id===task.id&&pin.digest===nightShiftTaskDigest(store,task))&&candidate(store,task,p.objectiveId)
    if(!c||c.phase!=='running'||c.epoch!==claim.epoch||!current.plan.enabled||current.plan.revision!==claim.epoch||!stillPinned||!task||task.status!=='todo'||isTaskExecutionPaused(store,task)||!dependencySatisfied(store,task)||host.health(projectId)){
      store.db.prepare("UPDATE night_shift_admissions SET status='rejected',reason='启动前计划/任务/授权/健康变化' WHERE lease_id=? AND status='reserved'").run(claim.id)
    }else{
      const beforeClaim=()=>{
        const actual=host.clock?.()??now, latest=readPlan(store,projectId),window=cycle(store,projectId,claim.cycleId)
        const lease=store.db.prepare("SELECT lease_until,status,task_digest FROM night_shift_admissions WHERE lease_id=? AND project_id=?").get(claim.id,projectId) as {lease_until:string;status:string;task_digest:string}|undefined
        const freshTask=store.getTask(claim.taskId)
        if(!window||window.phase!=='running'||actual<Date.parse(window.start_at)||actual>=Date.parse(window.cutoff_at)||!latest.plan.enabled||latest.plan.revision!==claim.epoch||
          !lease||lease.status!=='reserved'||actual>=Date.parse(lease.lease_until)||!freshTask||freshTask.projectId!==projectId||nightShiftTaskDigest(store,freshTask)!==lease.task_digest||
          !candidate(store,freshTask,p.objectiveId)||isTaskExecutionPaused(store,freshTask)||host.health(projectId))throw new Error('夜班领取前截止/租约/计划/任务/健康复核不通过')
      }
      beforeClaim()
      const outcome=host.start(claim.taskId,beforeClaim)
      if(outcome.kind==='workflow_accepted'&&!outcome.deduplicated&&outcome.taskId===claim.taskId&&store.db.prepare("SELECT 1 FROM workflow_task_starts WHERE project_id=? AND task_id=? AND run_id=? AND state='registered'").get(projectId,claim.taskId,outcome.runId)){
        store.db.prepare("UPDATE night_shift_admissions SET status='registered',run_id=? WHERE lease_id=? AND status='reserved'").run(outcome.runId,claim.id)
      }else if(outcome.kind==='rejected'){
        store.db.prepare("UPDATE night_shift_admissions SET status='rejected',reason=? WHERE lease_id=? AND status='reserved'").run(outcome.code,claim.id)
      }else{
        store.db.prepare("UPDATE night_shift_admissions SET status='unknown',reason='未取得唯一运行登记回执' WHERE lease_id=? AND status='reserved'").run(claim.id)
      }
    }
  }catch{
    store.db.prepare("UPDATE night_shift_admissions SET status='unknown',reason='运行结果未知，禁止自动重复' WHERE lease_id=? AND status='reserved'").run(claim.id)
  }
  return getNightShiftView(store,projectId,now)
}
export function tickNightShiftAll(store:AdeStore,host:NightShiftHost,now=Date.now()):void {
  for(const {id} of store.listProjects()){
    // Existing disabled projects are not operated or modified.
    if(!store.db.prepare('SELECT 1 FROM night_shift_plans WHERE project_id=?').get(id))continue
    try{tickNightShift(store,id,host,now);tickNightShift(store,id,host,now)}catch(err){console.error('[night-shift] project tick failed',id,err instanceof Error?err.message:String(err))}
  }
}
