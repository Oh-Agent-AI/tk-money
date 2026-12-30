import type { AdeStore } from '../db/store'
import { workflowRunBatchStatus, workflowBatchTerminal } from '../db/workflow-runs'
import { getManagerSettings } from '../db/manager-policy'
import { getTaskUnresolvedStopBlockReason } from '../db/stop-block-guard'
import { listProductionReservations } from '../db/actual-costs'

/** Conservative cap for workflow starts in ONE utility DB. A remote shared model requires its own semaphore. */
export const DEVICE_WORKFLOW_LIMIT = 2
export interface WorkflowCapacity { deviceLimit:number;projectLimit:number;deviceOccupied:number;projectOccupied:number;available:boolean;occupants:readonly {key:string;projectId:string;taskId:string|null;reason:string}[] }

/** Paused/needs_review are deliberately retained until every resume/revision execution path is fenced. */
export function workflowCapacity(store:AdeStore, projectId:string, excludeClaimTaskId?:string):WorkflowCapacity {
  const occupants:Array<{key:string;projectId:string;taskId:string|null;reason:string}>=[]
  // Other projects contribute only identifiers/capacity facts, never kit inputs or content.
  const runs=(store.db.prepare(`SELECT r.id,r.project_id,r.task_id,
    CASE WHEN json_valid(r.items_json) THEN json_array_length(r.items_json) ELSE NULL END AS declared,
    (SELECT COUNT(*) FROM workflow_items i WHERE i.run_id=r.id) AS tracked,
    (SELECT COUNT(*) FROM workflow_items i WHERE i.run_id=r.id AND i.state NOT IN ('running','waiting_review','needs_review','completed','failed','cancelled')) AS invalid
    FROM workflow_runs r`).all() as Array<{id:string;project_id:string;task_id:string|null;declared:number|null;tracked:number;invalid:number}>).map(row=>({id:row.id,projectId:row.project_id,taskId:row.task_id,registryInconsistent:row.declared===null||row.declared<1||row.declared!==row.tracked||row.invalid>0}))
  const represented=new Set<string>()
  for(const run of runs){
    const status=run.registryInconsistent ? 'registry_inconsistent' : workflowRunBatchStatus(store,run.id)
    if(status==='registry_inconsistent'||!workflowBatchTerminal(status)){
      occupants.push({key:run.id,projectId:run.projectId,taskId:run.taskId,reason:status})
      if(run.taskId)represented.add(run.taskId)
    }
  }
  // Atomic task claim writes this before the coordinator registers a run. Crash or racing start cannot lose the slot.
  const claims=store.db.prepare(`SELECT s.id,s.project_id,s.task_id FROM workflow_task_starts s WHERE s.state='claiming' AND NOT EXISTS(SELECT 1 FROM workflow_runs r WHERE r.project_id=s.project_id AND r.request_id=s.id)`).all() as Array<{id:string;project_id:string;task_id:string}>
  for(const claim of claims){if(claim.task_id===excludeClaimTaskId)continue;occupants.push({key:claim.id,projectId:claim.project_id,taskId:claim.task_id,reason:'claiming'});represented.add(claim.task_id)}
  // A terminal projection does not release stop-unknown, outstanding metered reservation or still-running delegated agent.
  for(const run of runs){
    if(!run.taskId||represented.has(run.taskId))continue
    const task=store.getTask(run.taskId)
    const unknown=task && (getTaskUnresolvedStopBlockReason(store,task) || store.listAgentRuns(task.id).some(r=>r.status==='running') || listProductionReservations(store,run.projectId,{taskId:task.id,status:['reserved','expired']}).some(r=>r.receiptId===null))
    if(unknown){occupants.push({key:`unknown:${run.taskId}`,projectId:run.projectId,taskId:run.taskId,reason:'unsettled execution/stop'});represented.add(run.taskId)}
  }
  const projectLimit=Math.min(DEVICE_WORKFLOW_LIMIT,getManagerSettings(store,projectId).policy.maxConcurrentTaskRuns??1)
  const deviceOccupied=occupants.length,projectOccupied=occupants.filter(o=>o.projectId===projectId).length
  return {deviceLimit:DEVICE_WORKFLOW_LIMIT,projectLimit,deviceOccupied,projectOccupied,available:deviceOccupied<DEVICE_WORKFLOW_LIMIT&&projectOccupied<projectLimit,occupants}
}
