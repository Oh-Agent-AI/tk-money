import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type {
  AccountCapabilities,
  AccountStage,
  AgentRole,
  Platform,
  SkillMeta,
  ToolRiskLevel
} from '../../shared/contracts'
import { loadSkillsFromDir, parseSkillMarkdown } from '../skills/skill-loader'
import { getToolSpec, listBuiltinTools } from '../tools/tool-registry'
import { TASK_SCOPED_WORKSPACE_TOOLS } from '../../shared/workspace-task-authorization'

const WORKSPACE_ROOT = path.resolve(__dirname, '../../..')
const SKILLS_DIR = path.join(WORKSPACE_ROOT, 'skills')

const VALID_SCOPES = new Set<SkillMeta['scope']>([
  'platform',
  'category',
  'research',
  'replication',
  'stage',
  'export',
  'custom'
])
const VALID_PLATFORMS = new Set<Platform>(['tiktok', 'youtube_shorts', 'x', 'xiaohongshu', 'discourse', 'owned_site'])
const VALID_STAGES = new Set<AccountStage>([
  'setup',
  'warmup',
  'limited',
  'selling',
  'scaling',
  'paused'
])
const VALID_ROLES = new Set<AgentRole>([
  'coordinator',
  'research',
  'creative',
  'compliance',
  'channel_tiktok',
  'channel_youtube',
  'channel_x',
  'channel_xiaohongshu',
  'channel_discourse',
  'growth_analyst'
])
const VALID_RISK_LEVELS = new Set<ToolRiskLevel>(['read', 'write', 'publish', 'spend'])
const VALID_CAPABILITIES = new Set<keyof AccountCapabilities>([
  'canBrowse',
  'canPublish',
  'canAttachProduct',
  'canAutoPublish',
  'canSpendAds'
])
const VALID_SOURCES = new Set(['builtin', '4a_bridge', 'browser_cdp', 'platform_api'])

describe('skill-loader', () => {
  it('loads the legacy and pilot skills from skills/ with valid metadata and non-empty body', () => {
    const skills = loadSkillsFromDir(SKILLS_DIR)

    const expectedIds = [
      'platform-tiktok',
      'platform-youtube-shorts',
      'category-apparel-footwear',
      'category-toy',
      'research-competitor-teardown',
      'replication-fast-clone',
      'export-jianying-draft',
      'stage-warmup',
      'stage-conversion',
      'platform-x',
      'platform-xiaohongshu',
      'content-copywriting',
      'growth-analysis'
    ]

    const loadedById = new Map(skills.map((skill) => [skill.id, skill]))
    for (const id of expectedIds) {
      expect(loadedById.has(id)).toBe(true)
    }

    for (const skill of skills) {
      expect(skill.id.length).toBeGreaterThan(0)
      expect(skill.name.length).toBeGreaterThan(0)
      expect(skill.description.length).toBeGreaterThan(0)
      expect(VALID_SCOPES.has(skill.scope)).toBe(true)
      if (skill.scope === 'platform') expect(skill.platforms.length).toBeGreaterThan(0)
      if (skill.scope === 'stage') expect(skill.stages.length).toBeGreaterThan(0)
      for (const platform of skill.platforms) {
        expect(VALID_PLATFORMS.has(platform)).toBe(true)
      }
      for (const stage of skill.stages) {
        expect(VALID_STAGES.has(stage)).toBe(true)
      }
      expect(skill.content.trim().length).toBeGreaterThan(100)
      expect(path.isAbsolute(skill.filePath)).toBe(true)
    }

    expect(loadedById.get('platform-tiktok')?.platforms).toEqual(['tiktok'])
    expect(loadedById.get('platform-youtube-shorts')?.platforms).toEqual(['youtube_shorts'])
    expect(loadedById.get('stage-warmup')?.stages).toEqual(['warmup'])
    expect(loadedById.get('stage-conversion')?.stages).toEqual(['limited', 'selling', 'scaling'])
    expect(loadedById.get('export-jianying-draft')?.content).toContain('generate_capcut_draft.py')
  })

  it('gracefully returns an empty array when directory does not exist', () => {
    const missingDir = path.join(WORKSPACE_ROOT, 'does-not-exist-skills-dir')
    expect(loadSkillsFromDir(missingDir)).toEqual([])
  })

  it('parses block-style YAML arrays and rejects invalid frontmatter', () => {
    const sample = [
      '---',
      'id: custom-factory-rule',
      'name: "Factory Rule"',
      'description: Custom check for sole grip',
      'scope: custom',
      'platforms:',
      '  - tiktok',
      '  - youtube_shorts',
      'stages:',
      '  - selling',
      '---',
      '',
      '# Factory Rule',
      'Always include sole grip test.'
    ].join('\n')

    const parsed = parseSkillMarkdown('custom-factory-rule.md', sample)
    expect(parsed.id).toBe('custom-factory-rule')
    expect(parsed.name).toBe('Factory Rule')
    expect(parsed.scope).toBe('custom')
    expect(parsed.platforms).toEqual(['tiktok', 'youtube_shorts'])
    expect(parsed.stages).toEqual(['selling'])
    expect(parsed.content).toContain('Always include sole grip test.')

    expect(() => parseSkillMarkdown('bad.md', '# No frontmatter')).toThrow(/frontmatter/i)
    expect(() =>
      parseSkillMarkdown(
        'bad-scope.md',
        '---\nid: x\nname: X\ndescription: Y\nscope: invalid_scope\nplatforms: [tiktok]\nstages: [warmup]\n---\nBody'
      )
    ).toThrow(/Invalid skill scope/i)
  })
})

describe('tool-registry', () => {
  it('registers all 24 core tools with valid roles, risk levels, capabilities, and sources', () => {
    const tools = listBuiltinTools()
    expect(tools).toHaveLength(24)

    const expectedTools: Record<string, string> = {
      video_evidence_extract: '4a_bridge',
      fast_clone_blueprint: '4a_bridge',
      pro_clone_director_analysis: '4a_bridge',
      i2v_slot_generate: '4a_bridge',
      export_jianying_and_ffmpeg: '4a_bridge',
      competitor_public_inspect: 'browser_cdp',
      tiktok_studio_prefill: 'browser_cdp',
      tiktok_studio_publish: 'browser_cdp',
      tiktok_metrics_fetch: 'browser_cdp',
      youtube_studio_tag_product: 'browser_cdp',
      youtube_api_upload: 'platform_api',
      youtube_api_metrics: 'platform_api',
      sku_tier_analyze: 'builtin',
      compliance_dedup_hash: 'builtin',
      compliance_vlm_audit: 'builtin',
      roi_attribution_report: 'builtin',
      ads_budget_suggest: 'builtin',
      ads_spend_execute: 'builtin',
      generic_text_delivery: 'builtin',
      govuk_school_source_capture: 'builtin',
      agent_capture_frame: 'builtin',
      agent_read_input: 'builtin',
      agent_write_delivery: 'builtin',
      assemble_local_video: 'builtin'
    }

    for (const [name, expectedSource] of Object.entries(expectedTools)) {
      const spec = getToolSpec(name)
      expect(spec).toBeDefined()
      expect(spec?.source).toBe(expectedSource)
    }

    for (const tool of tools) {
      expect(tool.name.length).toBeGreaterThan(0)
      expect(tool.description.length).toBeGreaterThan(0)
      expect(VALID_RISK_LEVELS.has(tool.riskLevel)).toBe(true)
      expect(VALID_SOURCES.has(tool.source)).toBe(true)
      expect(tool.allowedRoles.length).toBeGreaterThan(0)
      for (const role of tool.allowedRoles) {
        expect(VALID_ROLES.has(role)).toBe(true)
      }
      if (tool.requiredCapability !== undefined) {
        expect(VALID_CAPABILITIES.has(tool.requiredCapability)).toBe(true)
      }
      if (tool.estimatedCostUsd !== undefined) {
        expect(tool.estimatedCostUsd).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it('enforces role separation and high-risk capability guards', () => {
    const tools = listBuiltinTools()

    // Creative must not have browser_cdp tools
    const creativeBrowserTools = tools.filter(
      (t) => t.source === 'browser_cdp' && t.allowedRoles.includes('creative')
    )
    expect(creativeBrowserTools).toEqual([])

    // Compliance and growth_analyst are strictly read-only
    for (const tool of tools) {
      // Task-scoped workspace tools are authorized by the host-built task
      // authorization (project/task/Run/outputs/inputs/quota), not by role.
      if (TASK_SCOPED_WORKSPACE_TOOLS.has(tool.name)) continue
      if (tool.allowedRoles.includes('compliance')) {
        expect(tool.riskLevel).toBe('read')
      }
      if (tool.allowedRoles.includes('growth_analyst')) {
        expect(tool.riskLevel).toBe('read')
      }
    }

    // Spend tool is guarded by canSpendAds
    const spendTool = getToolSpec('ads_spend_execute')
    expect(spendTool?.riskLevel).toBe('spend')
    expect(spendTool?.requiredCapability).toBe('canSpendAds')

    // Unknown tool returns undefined
    expect(getToolSpec('non_existent_tool')).toBeUndefined()
  })

  it('marks every registered tool with an honest implementation status (C5)', () => {
    const tools = listBuiltinTools()
    for (const tool of tools) {
      expect(['implemented', 'planned']).toContain(tool.status)
    }
  })

  it('marks exactly the executor-invoked set as implemented (grep-verified: task-executor + four-a-bridge)', () => {
    const implemented = listBuiltinTools()
      .filter((t) => t.status === 'implemented')
      .map((t) => t.name)
      .sort()
    expect(implemented).toEqual([
      'agent_capture_frame',
      'agent_read_input',
      'agent_write_delivery',
      'assemble_local_video',
      'compliance_dedup_hash',
      'export_jianying_and_ffmpeg',
      'fast_clone_blueprint',
      'generic_text_delivery',
      'govuk_school_source_capture'
    ])
  })

  it('keeps guardrail lookups intact and exposes status through getToolSpec', () => {
    expect(getToolSpec('fast_clone_blueprint')?.status).toBe('implemented')
    expect(getToolSpec('export_jianying_and_ffmpeg')?.status).toBe('implemented')
    expect(getToolSpec('compliance_dedup_hash')?.status).toBe('implemented')
    // 未实现工具也必须能查到（登记还在，只是如实标为规划）
    expect(getToolSpec('ads_spend_execute')?.status).toBe('planned')
    expect(getToolSpec('compliance_vlm_audit')?.status).toBe('planned')
  })
})
