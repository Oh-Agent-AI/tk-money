import { AGENT_ROLES, type ExecutorId, type ToolSpec } from '../../shared/contracts'

// NOTE (HC-06/HC-07): for the task-scoped workspace/host tools below,
// allowedRoles is only a display/default hint. Admission is decided by the
// host-built WorkspaceTaskAuthorization (project + task + Run + declared
// outputs/inputs + operations + quota), never by this role list.

export const EXECUTOR_ENTRY_TOOLS: Readonly<Record<ExecutorId, string>> = {
  generic_agent: 'generic_text_delivery',
  video_research: 'fast_clone_blueprint',
  video_replication: 'export_jianying_and_ffmpeg',
  video_assembly: 'assemble_local_video',
  govuk_source_capture: 'govuk_school_source_capture',
  video_compliance: 'compliance_dedup_hash',
  workflow_kit: 'workflow_kit_run'
}

const BUILTIN_TOOLS: readonly ToolSpec[] = [
  // 4A Bridge Tools (reused from 4A-creative-team)
  {
    name: 'video_evidence_extract',
    description:
      'Extract frame sequences, Whisper transcript, and optional audio fingerprint evidence from a local reference video (4A visual-evidence-analysis bridge).',
    riskLevel: 'read',
    allowedRoles: ['research'],
    estimatedCostUsd: 0.02,
    source: '4a_bridge',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'fast_clone_blueprint',
    description:
      'Generate a lightweight Storyboard Blueprint and visual_lock.json for Fast Clone product testing from extracted video evidence.',
    riskLevel: 'read',
    allowedRoles: ['research'],
    estimatedCostUsd: 0.05,
    source: '4a_bridge',
    // 执行器真的会调用（task-executor / four-a-bridge）
    status: 'implemented'
  },
  {
    name: 'pro_clone_director_analysis',
    description:
      'Run full D1-D8 director multi-dimensional analysis (1fps beats, 10fps transitions, 5-frame motion grids, audio fingerprint) for Pro Clone S-tier winners.',
    riskLevel: 'read',
    allowedRoles: ['research'],
    estimatedCostUsd: 0.25,
    source: '4a_bridge',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'i2v_slot_generate',
    description:
      'Generate AI image-to-video clip for non-factory slots (MiniMax <=5-6s / LTX / Seedance) after G1-G6 prompt gates and visual_lock validation.',
    riskLevel: 'write',
    allowedRoles: ['creative'],
    estimatedCostUsd: 0.35,
    source: '4a_bridge',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'export_jianying_and_ffmpeg',
    description:
      'Dual-export editable JianYing/CapCut multi-track draft and publish-ready FFmpeg MP4 (--target both) via 4A-creative-team/scripts/generate_capcut_draft.py.',
    riskLevel: 'write',
    allowedRoles: ['creative'],
    estimatedCostUsd: 0.01,
    source: '4a_bridge',
    // 执行器真的会调用（task-executor / four-a-bridge）
    status: 'implemented'
  },

  // Browser CDP Tools (isolated per-account WebContentsView sandbox)
  {
    name: 'competitor_public_inspect',
    description:
      'Read-only browser inspection of user-submitted public competitor profiles, video pages, and public comment pain points.',
    riskLevel: 'read',
    allowedRoles: ['research'],
    requiredCapability: 'canBrowse',
    estimatedCostUsd: 0,
    source: 'browser_cdp',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'tiktok_studio_prefill',
    description:
      'Upload video, fill localized caption/hashtags, set AI-generated disclosure, attach Shop product if allowed, and capture pre-publish screenshot in TikTok Studio.',
    riskLevel: 'write',
    allowedRoles: ['channel_tiktok'],
    requiredCapability: 'canPublish',
    estimatedCostUsd: 0,
    source: 'browser_cdp',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'tiktok_studio_publish',
    description:
      'Click final Publish in TikTok Studio after explicit human publish_confirm approval.',
    riskLevel: 'publish',
    allowedRoles: ['channel_tiktok'],
    requiredCapability: 'canPublish',
    estimatedCostUsd: 0,
    source: 'browser_cdp',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'tiktok_metrics_fetch',
    description:
      'Read account followers, video views, completion rate, clicks, and TikTok Shop GMV snapshots from TikTok Studio analytics.',
    riskLevel: 'read',
    allowedRoles: ['channel_tiktok', 'growth_analyst'],
    requiredCapability: 'canBrowse',
    estimatedCostUsd: 0,
    source: 'browser_cdp',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'youtube_studio_tag_product',
    description:
      'Semi-automated YouTube Studio workflow to attach Shopee/Lazada Shopping product tags or Related Video links and publish after human confirmation.',
    riskLevel: 'publish',
    allowedRoles: ['channel_youtube'],
    requiredCapability: 'canAttachProduct',
    estimatedCostUsd: 0,
    source: 'browser_cdp',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },

  // Platform API Tools
  {
    name: 'youtube_api_upload',
    description:
      'Upload Shorts video via YouTube Data API v3 (videos.insert, ~1,600 quota units, selfDeclaredMadeForKids=false, default unlisted pending approval).',
    riskLevel: 'publish',
    allowedRoles: ['channel_youtube'],
    requiredCapability: 'canPublish',
    estimatedCostUsd: 0,
    source: 'platform_api',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'youtube_api_metrics',
    description:
      'Fetch YouTube Shorts views, watch time, subscriber delta, and engagement metrics via YouTube Data/Analytics API.',
    riskLevel: 'read',
    allowedRoles: ['channel_youtube', 'growth_analyst'],
    requiredCapability: 'canBrowse',
    estimatedCostUsd: 0,
    source: 'platform_api',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },

  // Built-in ADE Tools
  {
    name: 'sku_tier_analyze',
    description:
      'Classify project SKUs into S/A/B tiers based on gross margin rate, return risk, visual demo strength, and market demand.',
    riskLevel: 'read',
    allowedRoles: ['coordinator', 'research', 'growth_analyst'],
    estimatedCostUsd: 0.02,
    source: 'builtin',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'compliance_dedup_hash',
    description:
      'Compute SHA-256 and perceptual frame hashes to block duplicate uploads and prevent TikTok/YouTube Inauthentic Content flags.',
    riskLevel: 'read',
    allowedRoles: ['compliance', 'creative'],
    estimatedCostUsd: 0,
    source: 'builtin',
    // 执行器真的会调用（task-executor / four-a-bridge）
    status: 'implemented'
  },
  {
    name: 'compliance_vlm_audit',
    description:
      'Run VLM pre-publish review checking platform policy, Made-for-Kids safety, IP/trademark risk, distortion, and first-3-second hook quality.',
    riskLevel: 'read',
    allowedRoles: ['compliance'],
    estimatedCostUsd: 0.05,
    source: 'builtin',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'roi_attribution_report',
    description:
      'Aggregate organic/paid GMV, ad spend, completion rate, and SKU-level ROI into structured attribution reports and project memory updates.',
    riskLevel: 'read',
    allowedRoles: ['growth_analyst', 'coordinator'],
    estimatedCostUsd: 0.02,
    source: 'builtin',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'ads_budget_suggest',
    description:
      'Generate read-only paid boost / ad budget recommendations for validated high-potential creatives (no spend executed).',
    riskLevel: 'read',
    allowedRoles: ['growth_analyst', 'coordinator'],
    estimatedCostUsd: 0.02,
    source: 'builtin',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  },
  {
    name: 'generic_text_delivery',
    description:
      'Write a text or Markdown delivery for a promotion or research task into the run directory. Does not publish, spend, or start video replication.',
    riskLevel: 'read',
    allowedRoles: ['coordinator', 'research', 'creative', 'compliance', 'growth_analyst'],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'govuk_school_source_capture',
    description: 'Read a task-scoped CEO-approved exact GOV.UK source from the fixed registry through pinned HTTPS or the operator-configured pinned SSH collector; no arbitrary URL, credentials or publishing.',
    riskLevel: 'read', allowedRoles: ['research'], estimatedCostUsd: 0, source: 'builtin', status: 'implemented'
  },
  {
    name: 'assemble_local_video',
    description: 'Assemble an MP4 from declared project video clips using local FFmpeg.',
    riskLevel: 'write',
    allowedRoles: ['coordinator', 'creative'],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'agent_read_input',
    description: 'Read a verified input explicitly available to the current task.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'agent_capture_frame',
    description: 'Capture a PNG frame from a declared project video using local FFmpeg.',
    riskLevel: 'write',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'agent_write_delivery',
    description: 'Stage a text delivery using a key declared by the current task.',
    riskLevel: 'write',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'ads_spend_execute',
    description:
      'Execute paid ad spend action on platform ad manager (disabled by default in MVP; strictly gated by canSpendAds capability and first_spend human approval).',
    riskLevel: 'spend',
    allowedRoles: ['coordinator'],
    requiredCapability: 'canSpendAds',
    estimatedCostUsd: 0,
    source: 'builtin',
    // 只是登记了名字和描述，没有任何执行器代码调用它
    status: 'planned'
  }
]

// Workspace-only host tools participate in ToolSpec authorization/guardrail
// lookups but are not part of the legacy 21-tool BUILDIN list (their
// availability is resolved by the workspace registry and OutputSpec contract).
const WORKSPACE_HOST_TOOLS: readonly ToolSpec[] = [
  {
    name: 'workflow_kit_run',
    description:
      'Run a confirmed Task through a fixed-version Workflow Kit from the host catalog. 05D D1 provides the catalog, the execution contract and a static trial only; the start path is not wired and such a task is never handed to another executor.',
    riskLevel: 'read',
    // 与通用文本交付同一组非渠道角色：渠道与发布任务只能人工执行
    allowedRoles: ['coordinator', 'research', 'creative', 'compliance', 'growth_analyst'],
    estimatedCostUsd: 0,
    source: 'builtin',
    // 05D D1：目录、契约与静态试算已接入；启动路径在 D2 接线前保持 planned，不执行
    status: 'planned'
  },
  {
    name: 'agent_read_delivery',
    description: 'Read a staged workspace delivery draft in bounded chunks by declared output key.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'builtin',
    status: 'implemented'
  },
  {
    name: 'browser_open',
    description: 'Open the host-issued, anonymous read-only research browser session for this Run. Input: {}. Returns leaseId; no cookie/account session is ever used.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_navigate',
    description: 'Navigate the research lease to a URL whose origin is in the host-issued Grant. Input: {leaseId, url}. Returns a NavigationReceipt (loaded/failed/cancelled/blocked).',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_snapshot',
    description: 'Observe the currently loaded page with bounded host-extracted text plus an optional Playwright ARIA semantic tree and host-issued element refs. Input: {leaseId, offset?, maxChars?, expectedRevision?}. Returns pageRevision-bound text, links, headings and semantic elements when available.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_screenshot',
    description: 'Capture the currently loaded page into a host-registered PNG evidence receipt bound to pageRevision. Input: {leaseId, expectedRevision?}.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_close',
    description: 'Close this research Tab and release its Lease (idempotent). Input: {leaseId, reason?}. Use browser_release to keep the Tab. Never clears any account session storage.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_click',
    description: 'Host-test-only interaction: click one element from the latest semantic snapshot once. Requires explicit local-test capability and a snapshot-bound ref.',
    riskLevel: 'write',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_fill',
    description: 'Host-test-only interaction: fill one snapshot-bound editable element once. The value is never echoed in receipts or logs.',
    riskLevel: 'write',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_wait',
    description: 'Host-test-only interaction: wait for one snapshot-bound element to become visible or hidden within a bounded timeout.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_list_tabs',
    description: 'List Tabs in the current browser Context that the current Grant is allowed to access. Read-only; never accepts a worker id.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_attach',
    description: 'Claim the single active control Lease of an existing released Tab in the same Context. Input: {tabId}. Host derives Worker/Grant; a fresh snapshot is required.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  },
  {
    name: 'browser_release',
    description: 'Release control of a Tab without closing it. Input: {leaseId, reason?}. Context and page remain available for a later attach.',
    riskLevel: 'read',
    allowedRoles: [...AGENT_ROLES],
    estimatedCostUsd: 0,
    source: 'browser_harness',
    status: 'implemented'
  }
]

const TOOL_MAP = new Map<string, ToolSpec>(
  [...BUILTIN_TOOLS, ...WORKSPACE_HOST_TOOLS].map((tool) => [tool.name, tool])
)

export function listBuiltinTools(): ToolSpec[] {
  return BUILTIN_TOOLS.map((tool) => ({
    ...tool,
    allowedRoles: [...tool.allowedRoles]
  }))
}

export function getToolSpec(name: string): ToolSpec | undefined {
  const tool = TOOL_MAP.get(name)
  if (!tool) return undefined
  return {
    ...tool,
    allowedRoles: [...tool.allowedRoles]
  }
}
