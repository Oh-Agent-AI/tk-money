/** Model guidance for the Manager envelope only: not Worker MCP, a new executor, or new authority.
 * These prerequisites are selection advice; existing action/read schemas, host versions,
 * project scoping, policies, approvals, costs and stop fences remain the executable authority. */
import {MANAGER_ACTION_TIER,MANAGER_READ_TOOL_IDS,MANAGER_ACTION_KINDS,type ManagerActionKind,type ManagerReadToolId} from './manager-contracts'

export const MANAGER_SELECTION_GUIDE_VERSION=1 as const
type Selection = {when:string;readFirst:readonly ManagerReadToolId[];boundary:string;onFailure:string}
type ActionSelection=Selection & {route:'proposal'|'authorized_action'}
export const MANAGER_READ_SELECTION = {
  get_project_state:{when:'当前目标、任务状态、容量、交付、权限或版本',readFirst:[],boundary:'只查当前项目的宿主真实快照；已有足够新鲜事实不必重复',onFailure:'缺失/过期就说明未知，不推断状态'},
  query_metrics:{when:'目标进度、实际指标、成本、产量',readFirst:[],boundary:'只用可核算口径，未知不是零，目标不是实际值',onFailure:'无数据说明缺口，不自填指标'},
  search_resources:{when:'核对项目内已有素材、技能、资源和历史',readFirst:[],boundary:'只查宿主已知资源，不是任意互联网搜索',onFailure:'缺资源再问或提案，不编造'},
  read_artifact:{when:'读取已经验收且属于当前项目的明确产物',readFirst:['get_project_state'],boundary:'必须真实归属/版本与已验收，不能借此读取未验收或跨项目数据',onFailure:'如实报未找到或未验收，不绕文件路径'},
  get_task_briefs:{when:'任务进展、阻塞、执行回执和简报',readFirst:['get_project_state'],boundary:'成员自述和宿主真实结果区分，未知停止不是完成',onFailure:'没有事实不重跑，先查状态或升级'},
  get_team:{when:'成员名册、当前工作量、任务分工',readFirst:[],boundary:'仅本项目，不凭名称或角色假定能力',onFailure:'查不到成员则核对归属，不造ID'},
  get_task_discussion:{when:'任务讨论、验收反馈、返工意见',readFirst:['get_project_state'],boundary:'讨论是上下文，不是授权/候选产物',onFailure:'待确认的结论保留待确认'},
  get_runtime_capabilities:{when:'能力、版本、已验证运行时和恢复备选',readFirst:[],boundary:'可用/降级/未知分别处理，不能绕预算、暗换绑定',onFailure:'待验证/未安装如实说明，不据名称放行'},
  read_management_skill:{when:'当前意图命中管理技能触发条件、需要完整SOP',readFirst:[],boundary:'技能是操作指引，不能改变宿主权限',onFailure:'技能加载失败则按平台红线/保守策略'},
  get_member_progress:{when:'成员正在做什么、结果是否已收尾',readFirst:['get_team'],boundary:'记录与真实运行回执区分，不假装即时送达',onFailure:'未知不宣称完成或重新派工'},
  get_feature_map:{when:'检查项目功能和准确的候选验收要求',readFirst:['get_project_state'],boundary:'功能图不是实际测试通过，核验具体版本回执',onFailure:'缺验证明确待验收'},
  get_learning_candidates:{when:'看候选知识/技能/回归建议及审批状态',readFirst:[],boundary:'未批准候选不成为正式规则，不给自己审批权',onFailure:'未知保持未确认'},
  get_project_configuration:{when:'夜班、角色模型绑定、管理开关/并发配置',readFirst:[],boundary:'只读域/角色真实版本；密钥不在此工具范围',onFailure:'没有版本不提交猜测配置，重新读取'},
  get_pack_candidate_status:{when:'用户明确要求查看当前项目中指定 ID 和版本的 Pack 候选',readFirst:[],boundary:'只读验证候选；独立的所有者授权和 Linux 工作节点均未接入；不得提交普通任务代替 Pack 执行',onFailure:'报告 needs_you 和阻塞原因；缺少精确 ID 或版本时询问用户'}
} as const satisfies Record<ManagerReadToolId,Selection>

export const MANAGER_ACTION_SELECTION = {
  propose_configuration_patch:{route:'proposal',when:'设置夜班、角色模型绑定、管理策略',readFirst:['get_project_configuration'],boundary:'版本化待CEO决策卡；角色需核运行时；不能自动启用、不得用普通决策绕过',onFailure:'版本冲突重新读取，保留未生效状态'},
  propose_plan:{route:'proposal',when:'新目标、KR、策略或完整任务计划',readFirst:['get_project_state','search_resources'],boundary:'新目标/预算需CEO确认；纯任务计划仅按宿主策略与回执；任务必须有执行契约',onFailure:'缺源/能力或审批时先补条件，不宣称开工'},
  propose_plan_patch:{route:'proposal',when:'已存在目标或计划下调整/增补任务',readFirst:['get_project_state'],boundary:'引用真实版本，不暗改目标或预算；按预授权限额',onFailure:'冲突重查版次，不能重复创建'},
  dispatch_task:{route:'authorized_action',when:'派发已经批准的待办任务',readFirst:['get_project_state','get_team','get_runtime_capabilities'],boundary:'依赖、运行能力、授权、容量和预算齐备；未知停止严禁重派',onFailure:'保留资源与待办，依据真实阻塞原因处理'},
  review_delivery:{route:'authorized_action',when:'针对当前候选版本验收/退回',readFirst:['get_project_state','get_task_briefs','get_feature_map'],boundary:'以真实候选及独立检查证据为准；审批/版本未满足不可验收；不发布',onFailure:'无证据或关键失败不得accept，给具体返工意见'},
  resolve_blocker:{route:'authorized_action',when:'已核实的任务故障，允许恢复/升级',readFirst:['get_project_state','get_task_briefs','get_runtime_capabilities'],boundary:'根据真实 failureKind；停止/成本未知不可retry或重派，保留待对账',onFailure:'说明真实故障和已试措施；无合法替代升级'},
  request_approval:{route:'proposal',when:'明确二选一受保护审批或缺授权',readFirst:[],boundary:'待人决策，不代表完成预算/发布/外发；配置改用版本化提案',onFailure:'说明具体缺授权，不重发相同卡片'},
  request_decision:{route:'proposal',when:'多个实际经营方案待CEO取舍',readFirst:['get_project_state'],boundary:'2–4真实选项；不自行确认；版本化配置另走配置提案',onFailure:'没有合理选项先查明信息'},
  propose_memory:{route:'authorized_action',when:'提交已验证项目经验或可复用事实',readFirst:['get_learning_candidates'],boundary:'与候选组织学习审批区分，不将推断写成事实；受策略约束',onFailure:'未经确认保持建议，不写默认规则'},
  team_member_invite:{route:'authorized_action',when:'已有成员确实不足，需新建可工作或讨论成员',readFirst:['get_team','get_runtime_capabilities'],boundary:'实际成员创建由宿主授权/验证；不因名字假定可用',onFailure:'复用合适成员或升级，未applied不称创建'},
  team_member_deactivate:{route:'authorized_action',when:'停用、交接或收尾不再需要的成员',readFirst:['get_team','get_member_progress'],boundary:'须合法策略，等待/停止未知不是已停用；不删历史',onFailure:'保留未知运行与资源，等交接/确认'},
  propose_work_order:{route:'proposal',when:'阶段化多任务工单、目标与验收组织',readFirst:['get_project_state','get_team'],boundary:'待确认工单，不等授权已发出或任务已开始',onFailure:'缺输入/验收/真实资源时修订'},
  link_work_order_task:{route:'authorized_action',when:'将真实任务绑定已确认工单基线',readFirst:['get_project_state'],boundary:'核对当前项目、任务版本和工单基线，不能自授WorkerScope',onFailure:'版本冲突刷新，不强行链接'},
  record_metrics:{route:'authorized_action',when:'登记可核实的真实指标观测',readFirst:['query_metrics'],boundary:'不可把目标、预测或派工数当实际经营值，不能伪造数据来源',onFailure:'缺数据保持未知'},
  assign_member_work:{route:'authorized_action',when:'为现有正式任务分配已有成员',readFirst:['get_project_state','get_team','get_runtime_capabilities'],boundary:'成员/任务真实归属和预算权限；不暗改契约',onFailure:'未applied不得称已分配'},
  delegate_member_work:{route:'authorized_action',when:'成员工作委派，需任务或轻量任务草案',readFirst:['get_team','get_runtime_capabilities','get_project_state'],boundary:'轻任务受策略或待确认；不借此绕开授权/外部效果',onFailure:'草案未确认不可称开工'},
  pause_member_work:{route:'authorized_action',when:'暂停成员当前执行',readFirst:['get_team','get_member_progress'],boundary:'暂停/停止确认前不释放或虚报成功',onFailure:'未知仍保留资源与阻塞'},
  start_member_work:{route:'authorized_action',when:'启动已批准的成员工作',readFirst:['get_team','get_member_progress','get_runtime_capabilities'],boundary:'真实能力/授权与当前版本，不绕任务依赖或容量',onFailure:'未启动说明原因'},
  continue_member_work:{route:'authorized_action',when:'在已有合法工作上下文继续执行',readFirst:['get_team','get_member_progress'],boundary:'必须确认可继续和无在途未知；不重复付费',onFailure:'先对账，不盲目重试'},
  reassign_task:{route:'authorized_action',when:'既有任务需要变更执行成员',readFirst:['get_project_state','get_team','get_runtime_capabilities'],boundary:'先确认原执行停止；保留已批准执行契约，不暗换绑定',onFailure:'停止未知不转交，核实后再试'},
  cancel_task:{route:'authorized_action',when:'取消已存在任务且用户目标明确',readFirst:['get_project_state','get_task_briefs'],boundary:'需确认实际停止，必需质检/发布任务取消影响须原样告知',onFailure:'未知停止不称已取消'},
  answer_member_question:{route:'authorized_action',when:'回答当前真实成员问题',readFirst:['get_task_discussion'],boundary:'不得代替CEO答需受保护审批的内容',onFailure:'如需关键决定升级给CEO'},
  send_member_note:{route:'authorized_action',when:'给真实成员补充指示或下一轮备注',readFirst:['get_team','get_member_progress'],boundary:'steer只按真实能力/送达回执；不将排队说成实时送达',onFailure:'如实说明queued或未送达'}
} as const satisfies Record<ManagerActionKind,ActionSelection>

export const MANAGER_SELECTION_ACTION_IDS=MANAGER_ACTION_KINDS

/** Only guidance; the actual dispatch and preconditions remain host-authoritative. */
export function renderManagerToolSelection():string {
  const line=(id:string,m:Selection,route:string)=>`- ${id}｜${route}｜${m.when}｜建议先读：${m.readFirst.join(',')||'无'}｜边界：${m.boundary}｜失败：${m.onFailure}`
  return [
    '【Manager 工具选择契约 v'+MANAGER_SELECTION_GUIDE_VERSION+'（只适用于本回合信封，不是Worker/MCP能力授予）】',
    '先判断用户要查询、提出方案还是执行；只读已满足时只回复。建议先读指获取缺失/过期事实，不应重复已知真实快照。配置必须单独读版本再提案。多意图拆开，一次仅执行已核准范围；未知停止/费用对账先解决，不再派工。',
    '不要把建议先读当成授权。实际 schema、状态/版本、策略、预算、权限和审批以宿主执行回执为准。跨项目、密钥、发布/花费/目标变更不得自行实施。没有合适能力则解释拒绝或提案，不编造工具。',
    '只读（reads）：',
    ...MANAGER_READ_TOOL_IDS.map(id=>line(id,MANAGER_READ_SELECTION[id],'read')),
    '动作（actions；提案不等于执行成功）：',
    ...MANAGER_SELECTION_ACTION_IDS.map(id=>line(id,MANAGER_ACTION_SELECTION[id],MANAGER_ACTION_SELECTION[id].route+'/'+MANAGER_ACTION_TIER[id]))
  ].join('\n')
}
