import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AGENT_ROLES, TASK_TYPES } from '../../shared/contracts'
import { PROPOSED_EXECUTION_SHAPE, contractJsonSchema } from '../../shared/execution-contract'
import { WORK_BRIEF_INPUT_JSON_SCHEMA } from '../../shared/work-brief'
import { CONVERSATION_JSON_SCHEMA } from '../bot/conversation'
import { MANAGER_TURN_JSON_SCHEMA } from '../bot/manager-runtime'
import { readAttachedEngineFailure } from '../../shared/engine-failure'
import { CodexAppServerSession } from '../agent-session/legacy/codex-app-server-session'
import { GENERIC_DELIVERY_JSON_SCHEMA, GENERIC_MULTI_DELIVERY_JSON_SCHEMA } from '../executor/generic-agent'
import { actionJsonSchema } from '../executor/workspace-agent'
import { buildCliInvocation, runStructuredCli } from '../runtime/cli-runner'
import { codexContractPrompt, requiresPromptSchema } from '../runtime/codex-output'
import {
  CODEX_QUOTA_EXCEEDED_HINT,
  codexQuotaExceededError,
  isCodexQuotaExceededMessage
} from '../runtime/codex-errors'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

/**
 * 部分业务 JSON Schema 常量未导出（planner/task-executor 明确不改，cli-detector 未导出）。
 * 这里直接从源文件 AST 取变量初始化器表达式并在内存中求值，保证测试的是真实常量而非手抄副本。
 */
function loadSourceConst<T>(relPath: string, name: string, scope: Record<string, unknown> = {}): T {
  const absPath = fileURLToPath(new URL(`../../${relPath}`, import.meta.url))
  const code = readFileSync(absPath, 'utf-8')
  const sf = ts.createSourceFile(absPath, code, ts.ScriptTarget.Latest, true)
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) {
        const expr = decl.initializer.getText(sf)
        const keys = Object.keys(scope)
        return new Function(...keys, `return (${expr})`)(...keys.map((k) => scope[k])) as T
      }
    }
  }
  throw new Error(`Constant ${name} not found in ${relPath}`)
}

const COORDINATOR_PLAN_JSON_SCHEMA = loadSourceConst<Record<string, unknown>>(
  'utility/coordinator/planner.ts',
  'COORDINATOR_PLAN_JSON_SCHEMA',
  { TASK_TYPES, AGENT_ROLES, contractJsonSchema, PROPOSED_EXECUTION_SHAPE }
)
const CONNECTIVITY_INFERENCE_JSON_SCHEMA = loadSourceConst<Record<string, unknown>>(
  'utility/runtime/cli-detector.ts',
  'CONNECTIVITY_INFERENCE_JSON_SCHEMA'
)
const STORYBOARD_ENRICHMENT_JSON_SCHEMA = loadSourceConst<Record<string, unknown>>(
  'utility/executor/task-executor.ts',
  'STORYBOARD_ENRICHMENT_JSON_SCHEMA'
)
const CREATIVE_SCRIPT_POLISH_JSON_SCHEMA = loadSourceConst<Record<string, unknown>>(
  'utility/executor/task-executor.ts',
  'CREATIVE_SCRIPT_POLISH_JSON_SCHEMA'
)
const COMPLIANCE_AUDIT_JSON_SCHEMA = loadSourceConst<Record<string, unknown>>(
  'utility/executor/task-executor.ts',
  'COMPLIANCE_AUDIT_JSON_SCHEMA'
)

function strictObject(
  properties: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
    ...extra
  }
}

const NATIVE_SYNTHETIC_SCHEMA = strictObject({
  answer: { type: 'string', description: '回答正文' },
  score: { type: 'integer', enum: [1, 2, 3] },
  tags: { type: 'array', items: { type: 'string' } },
  detail: strictObject({ label: { type: 'string' }, flag: { type: 'boolean' } }),
  note: { anyOf: [{ type: 'string' }, { type: 'null' }] }
})

interface MatrixCase {
  name: string
  schema: unknown
  prompt: boolean
}

const matrixCases: MatrixCase[] = [
  { name: '严格原生对象（基础标量 + enum + 注解 + items）', schema: NATIVE_SYNTHETIC_SCHEMA, prompt: false },
  {
    name: 'anyOf 分支内 type:null 与标量联合（Codex nullable 推荐形态）',
    schema: strictObject({ v: { anyOf: [{ type: 'number' }, { type: 'null' }] } }),
    prompt: false
  },
  { name: '非对象根：字符串 type', schema: { type: 'string' }, prompt: true },
  { name: '非对象根：数组 type', schema: { type: 'array', items: { type: 'string' } }, prompt: true },
  { name: '非对象根：null 值', schema: null, prompt: true },
  { name: '非对象根：空对象字面量 {}', schema: {}, prompt: true },
  {
    name: '根为 anyOf 联合但无 type:object（如 actionJsonSchema）',
    schema: { anyOf: [strictObject({ a: { type: 'string' } })] },
    prompt: true
  },
  {
    name: '对象缺 additionalProperties',
    schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
    prompt: true
  },
  {
    name: '对象 additionalProperties:true',
    schema: { type: 'object', additionalProperties: true, properties: { a: { type: 'string' } }, required: ['a'] },
    prompt: true
  },
  {
    name: '对象 additionalProperties 为子 schema（map 形态）',
    schema: { type: 'object', additionalProperties: { type: 'string' }, properties: { a: { type: 'string' } }, required: ['a'] },
    prompt: true
  },
  {
    name: '对象缺 properties',
    schema: { type: 'object', additionalProperties: false, required: [] },
    prompt: true
  },
  {
    name: '对象缺 required',
    schema: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } },
    prompt: true
  },
  {
    name: 'required 未覆盖全部属性',
    schema: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' }, b: { type: 'string' } }, required: ['a'] },
    prompt: true
  },
  {
    name: 'required 含非属性 key',
    schema: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a', 'ghost'] },
    prompt: true
  },
  {
    name: 'required 含重复 key',
    schema: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a', 'a'] },
    prompt: true
  },
  {
    name: 'required 含非字符串项',
    schema: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: [1] },
    prompt: true
  },
  { name: 'type:object 但 properties 为空 {}（保守走 Prompt）', schema: strictObject({}), prompt: true },
  {
    name: '嵌套对象可选属性',
    schema: strictObject({ nested: { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } }, required: [] } }),
    prompt: true
  },
  {
    name: 'type 数组 [string,null]（nullable union 走 Prompt）',
    schema: strictObject({ v: { type: ['string', 'null'] } }),
    prompt: true
  },
  {
    name: 'type 数组 [object,null]',
    schema: strictObject({ v: { ...strictObject({ a: { type: 'string' } }), type: ['object', 'null'] } }),
    prompt: true
  },
  {
    name: '单独 type:null 不在 anyOf 分支内（保守走 Prompt）',
    schema: strictObject({ v: { type: 'null' } }),
    prompt: true
  },
  {
    name: '嵌套 type:null 作为 anyOf 分支（原生）',
    schema: strictObject({ v: { anyOf: [{ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a'] }, { type: 'null' }] } }),
    prompt: false
  },
  { name: 'array 缺 items', schema: strictObject({ arr: { type: 'array' } }), prompt: true },
  { name: 'array items 为 {}（无约束）', schema: strictObject({ arr: { type: 'array', items: {} } }), prompt: true },
  {
    name: 'array items 为开放对象',
    schema: strictObject({ arr: { type: 'array', items: { type: 'object', properties: { a: { type: 'string' } } } } }),
    prompt: true
  },
  { name: 'anyOf 空数组', schema: strictObject({ v: { anyOf: [] } }), prompt: true },
  {
    name: 'anyOf 含不兼容分支（分支可选字段）',
    schema: strictObject({ v: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } }, required: [] }] } }),
    prompt: true
  },
  {
    name: 'anyOf 与非白名单组合（与 type 混写）',
    schema: strictObject({ v: { type: 'string', anyOf: [{ type: 'string' }] } }),
    prompt: true
  },
  {
    name: '字符串合法 enum',
    schema: strictObject({ role: { type: 'string', enum: ['hook', 'cta'] } }),
    prompt: false
  },
  { name: 'enum 空数组', schema: strictObject({ role: { type: 'string', enum: [] } }), prompt: true },
  { name: 'enum 含对象元素', schema: strictObject({ v: { type: 'string', enum: [{ a: 1 }] } }), prompt: true },
  { name: 'enum 含 null 元素', schema: strictObject({ v: { type: 'string', enum: ['a', null] } }), prompt: true },
  { name: 'enum 与 type 不匹配（string 含数字）', schema: strictObject({ v: { type: 'string', enum: ['a', 1] } }), prompt: true },
  { name: 'enum 与 type 不匹配（integer 含小数）', schema: strictObject({ v: { type: 'integer', enum: [1.5] } }), prompt: true },
  { name: 'object 上使用标量 enum', schema: strictObject({ v: { type: 'object', additionalProperties: false, properties: { a: { type: 'string' } }, required: ['a'], enum: ['a'] } }), prompt: true },
  {
    name: 'description/title 纯注解走原生',
    schema: strictObject({ v: { type: 'string', description: '说明', title: '标题' }, }, { description: '根说明', title: '根标题' }),
    prompt: false
  },
  { name: 'description 非字符串（类型异常 fail-safe）', schema: strictObject({ v: { type: 'string', description: 123 } }), prompt: true },
  {
    name: '字段错位：string 上带 items',
    schema: strictObject({ v: { type: 'string', items: { type: 'string' } } }),
    prompt: true
  },
  {
    name: '字段错位：string 上带 properties/additionalProperties',
    schema: strictObject({ v: { type: 'string', properties: { a: { type: 'string' } }, additionalProperties: false } }),
    prompt: true
  }
]

const FORBIDDEN_KEYWORDS: Array<[string, Record<string, unknown>]> = [
  ['oneOf', { oneOf: [{ type: 'string' }, { type: 'number' }] }],
  ['allOf', { allOf: [{ type: 'string' }] }],
  ['$ref', { $ref: '#/$defs/Foo' }],
  ['$defs', { $defs: { Foo: { type: 'string' } } }],
  ['definitions', { definitions: { Foo: { type: 'string' } } }],
  ['not', { not: { type: 'number' } }],
  ['if', { if: { type: 'string' } }],
  ['then', { then: { type: 'string' } }],
  ['else', { else: { type: 'string' } }],
  ['dependentSchemas', { dependentSchemas: { a: { type: 'string' } } }],
  ['dependentRequired', { dependentRequired: { a: ['b'] } }],
  ['patternProperties', { patternProperties: { '^x': { type: 'string' } } }],
  ['propertyNames', { propertyNames: { maxLength: 4 } }],
  ['unevaluatedProperties', { unevaluatedProperties: false }],
  ['minProperties', { minProperties: 1 }],
  ['maxProperties', { maxProperties: 3 }],
  ['minLength', { minLength: 1 }],
  ['maxLength', { maxLength: 20 }],
  ['pattern', { pattern: '^[a-z]+$' }],
  ['format', { format: 'date-time' }],
  ['minimum', { minimum: 0 }],
  ['maximum', { maximum: 100 }],
  ['exclusiveMinimum', { exclusiveMinimum: 0 }],
  ['exclusiveMaximum', { exclusiveMaximum: 100 }],
  ['multipleOf', { multipleOf: 5 }],
  ['minItems', { minItems: 1 }],
  ['maxItems', { maxItems: 5 }],
  ['uniqueItems', { uniqueItems: true }],
  ['prefixItems', { prefixItems: [{ type: 'string' }] }],
  ['const', { const: 'fixed' }],
  ['default', { default: 'x' }],
  ['$schema', { $schema: 'https://json-schema.org/draft/2020-12/schema' }],
  ['x-custom-constraint', { 'x-custom-constraint': { mode: 'strict' } }],
  ['未列随机关键字 foobarConstraint', { foobarConstraint: true }]
]

for (const [kw, fragment] of FORBIDDEN_KEYWORDS) {
  matrixCases.push({
    name: `禁止/未白名单关键字 ${kw} 在根对象属性上 → Prompt`,
    schema: strictObject({ v: { type: 'string', ...fragment } }),
    prompt: true
  })
}

describe('requiresPromptSchema 关键字矩阵', () => {
  it.each(matrixCases.map((c) => [c.name, c.schema, c.prompt] as const))(
    '%s',
    (_name, schema, expectedPrompt) => {
      expect(requiresPromptSchema(schema)).toBe(expectedPrompt)
    }
  )

  const nestedHosts: Array<[string, (frag: Record<string, unknown>) => Record<string, unknown>]> = [
    ['嵌套对象属性内', (frag) => strictObject({ outer: strictObject({ inner: { type: 'string', ...frag } }) })],
    ['数组 items 内', (frag) => strictObject({ arr: { type: 'array', items: { type: 'string', ...frag } } })],
    ['anyOf 分支内', (frag) => strictObject({ u: { anyOf: [{ type: 'string', ...frag }, { type: 'null' }] } })]
  ]
  const representativeKeywords = FORBIDDEN_KEYWORDS.filter(([kw]) =>
    ['oneOf', '$ref', 'not', 'if', 'dependentRequired', 'minLength', 'format', 'minimum', 'exclusiveMaximum', 'minItems', 'uniqueItems', 'const', 'x-custom-constraint'].includes(kw)
  )
  it.each(
    nestedHosts.flatMap(([hostLabel, build]) =>
      representativeKeywords.map(([kw, frag]) => [`${hostLabel}含 ${kw}`, build(frag), true] as const)
    )
  )('%s', (_name, schema, expectedPrompt) => {
    expect(requiresPromptSchema(schema)).toBe(expectedPrompt)
  })
})

interface BusinessContractRow {
  name: string
  schema: Record<string, unknown>
  expectedPrompt: boolean
  reason: string
}

const businessContracts: BusinessContractRow[] = [
  {
    name: 'MANAGER_TURN_JSON_SCHEMA',
    schema: MANAGER_TURN_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '根 required 仅部分属性（reply/actions/reads 等未全必填），且含 type:["string","null"] 类型数组与嵌套可选 claims 字段，有意走 Prompt。'
  },
  {
    name: 'CONVERSATION_JSON_SCHEMA',
    schema: CONVERSATION_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '根 required 只有 intent（reply/goalText/control 可选）且 goalText 为 type:["string","null"] 类型数组，有意走 Prompt。'
  },
  {
    name: 'GENERIC_DELIVERY_JSON_SCHEMA',
    schema: GENERIC_DELIVERY_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '根 outputs/brief 未全进 required，嵌套 brief 全字段可选，且含 type:["string","null"]、type:["object","null"] 类型数组，有意走 Prompt。'
  },
  {
    name: 'GENERIC_MULTI_DELIVERY_JSON_SCHEMA',
    schema: GENERIC_MULTI_DELIVERY_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '根 brief 可选未进 required，嵌套 brief 可选字段及 type:["object","null"] 类型数组，有意走 Prompt。'
  },
  {
    name: 'COORDINATOR_PLAN_JSON_SCHEMA',
    schema: COORDINATOR_PLAN_JSON_SCHEMA,
    expectedPrompt: true,
    reason: 'learning 为 type:["object","null"]，含 minItems/maxItems/minimum/format、多个 ["string","null"] 类型数组及 map 形态 additionalProperties 子 schema（对象缺 required 全必填），有意走 Prompt。'
  },
  {
    name: 'WORK_BRIEF_INPUT_JSON_SCHEMA',
    schema: WORK_BRIEF_INPUT_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '根 6 个属性均未列入 required（required:[]）且 brief 嵌套可选，违反 Codex 全必填约束，有意走 Prompt。'
  },
  {
    name: 'CONNECTIVITY_INFERENCE_JSON_SCHEMA',
    schema: CONNECTIVITY_INFERENCE_JSON_SCHEMA,
    expectedPrompt: false,
    reason: '严格 type:object、additionalProperties:false、required:["ok"] 精确覆盖唯一属性、无额外约束关键字，原生输出契约最可靠，有意走原生。'
  },
  {
    name: 'STORYBOARD_ENRICHMENT_JSON_SCHEMA',
    schema: STORYBOARD_ENRICHMENT_JSON_SCHEMA,
    expectedPrompt: false,
    reason: '所有层级对象均 additionalProperties:false 且 required 精确覆盖属性，数组 items 完整，enum 均为匹配 string 类型的标量，无禁用约束，有意走原生。'
  },
  {
    name: 'CREATIVE_SCRIPT_POLISH_JSON_SCHEMA',
    schema: CREATIVE_SCRIPT_POLISH_JSON_SCHEMA,
    expectedPrompt: false,
    reason: '全层级封闭对象、全属性必填，仅含 object/array/string 基础类型与 items，符合 Codex 严格原生 schema 子集，有意走原生。'
  },
  {
    name: 'COMPLIANCE_AUDIT_JSON_SCHEMA',
    schema: COMPLIANCE_AUDIT_JSON_SCHEMA,
    expectedPrompt: true,
    reason: '结构虽全必填封闭，但 hookScore 带 minimum:0 / maximum:100 数值约束关键字，按矩阵保守走 Prompt 由宿主 Zod 核验范围。'
  },
  {
    name: 'actionJsonSchema(4)',
    schema: actionJsonSchema(4),
    expectedPrompt: true,
    reason: '根为无 type:object 的 anyOf 联合，且分支内含可选字段、type:["string","null"]/["integer","null"]、maxItems(=maxActionsPerTurn)/minItems/minimum/maxChars 等约束，有意走 Prompt。'
  },
  {
    name: 'actionJsonSchema(8)',
    schema: actionJsonSchema(8),
    expectedPrompt: true,
    reason: '与 maxActions=4 同理：根 anyOf 联合 + 可选字段 + maxItems=8 数组上限及数值约束，maxActions 取值不改变其走 Prompt 的结论。'
  }
]

describe('业务契约 requiresPromptSchema 快照', () => {
  it.each(
    businessContracts.map(
      (row) => [`${row.name} → ${row.expectedPrompt ? 'Prompt' : '原生'}（${row.reason}）`, row.schema, row.expectedPrompt] as const
    )
  )(
    '%s',
    (_name, schema, expectedPrompt) => {
      expect(requiresPromptSchema(schema)).toBe(expectedPrompt)
    }
  )

  it('actionJsonSchema 根 anyOf 分支结构符合快照理由（maxActions 落到 maxItems）', () => {
    for (const max of [4, 8]) {
      const schema = actionJsonSchema(max)
      expect(schema.type).toBeUndefined()
      const anyOf = schema.anyOf as Array<Record<string, unknown>>
      expect(Array.isArray(anyOf)).toBe(true)
      const actions = (anyOf[0]!.properties as Record<string, Record<string, unknown>>).actions
      expect(actions.maxItems).toBe(max)
    }
  })
})

const baseInvocationFields = {
  schemaFilePath: '/tmp/p0a-schema.json',
  schemaJsonCompact: '',
  outputFilePath: '/tmp/p0a-output.json',
  workDir: '/tmp/p0a-work',
  timeoutSec: 120
}

describe('双路径参数与提示词拼接', () => {
  const cliCases: Array<{ label: string; schema: Record<string, unknown>; promptMode: boolean }> = [
    { label: '合成严格 schema（native）', schema: NATIVE_SYNTHETIC_SCHEMA, promptMode: false },
    { label: 'STORYBOARD_ENRICHMENT_JSON_SCHEMA（native 业务）', schema: STORYBOARD_ENRICHMENT_JSON_SCHEMA, promptMode: false },
    { label: 'MANAGER_TURN_JSON_SCHEMA（prompt 业务）', schema: MANAGER_TURN_JSON_SCHEMA, promptMode: true },
    { label: 'CONVERSATION_JSON_SCHEMA（prompt 业务）', schema: CONVERSATION_JSON_SCHEMA, promptMode: true },
    { label: 'WORK_BRIEF_INPUT_JSON_SCHEMA（prompt 业务）', schema: WORK_BRIEF_INPUT_JSON_SCHEMA, promptMode: true }
  ]

  it.each(cliCases.map((c) => [c.label, c.schema, c.promptMode] as const))(
    'buildCliInvocation 双路径一致：%s',
    (_label, schema, expectedPromptMode) => {
      expect(requiresPromptSchema(schema)).toBe(expectedPromptMode)
      const basePrompt = '请按契约输出结果'
      const effectivePrompt = expectedPromptMode ? codexContractPrompt(basePrompt, schema) : basePrompt
      const inv = buildCliInvocation({
        ...baseInvocationFields,
        schemaJsonCompact: JSON.stringify(schema),
        runtimeId: 'cli_codex',
        resolved: { executable: 'codex', prefixArgs: [], resolvedPath: '/usr/local/bin/codex' },
        codexPromptSchema: requiresPromptSchema(schema),
        prompt: effectivePrompt
      })
      expect(inv.args).toContain('--sandbox')
      expect(inv.args[inv.args.indexOf('--sandbox') + 1]).toBe('read-only')
      expect(inv.args).toContain('--json')
      const oIdx = inv.args.indexOf('-o')
      expect(oIdx).toBeGreaterThan(-1)
      expect(inv.args[oIdx + 1]).toBe('/tmp/p0a-output.json')
      expect(inv.args[inv.args.length - 1]).toBe('-')

      if (expectedPromptMode) {
        expect(inv.args).not.toContain('--output-schema')
        expect(inv.outputFilePath).toBe('/tmp/p0a-output.json')
        expect(effectivePrompt).toContain('[OUTPUT CONTRACT]')
        expect(effectivePrompt).toContain(JSON.stringify(schema))
      } else {
        expect(inv.args).toContain('--output-schema')
        expect(inv.args[inv.args.indexOf('--output-schema') + 1]).toBe('/tmp/p0a-schema.json')
        expect(effectivePrompt).not.toContain('[OUTPUT CONTRACT]')
        expect(effectivePrompt).toBe(basePrompt)
      }
    }
  )

  it.each(cliCases.map((c) => [c.label, c.schema, c.promptMode] as const))(
    'runStructuredCli 真实子进程 argv 与 stdin prompt：%s',
    async (_label, schema, expectedPromptMode) => {
      const dir = makeTempDir('p0a-cli-')
      const capturePath = join(dir, 'capture.json')
      const script = join(dir, 'fake-codex.mjs')
      writeFileSync(
        script,
        [
          "import { writeFileSync } from 'node:fs'",
          'const chunks = []',
          "process.stdin.on('data', (c) => chunks.push(c))",
          "process.stdin.on('end', () => {",
          "  writeFileSync(" + JSON.stringify(capturePath) + ", JSON.stringify({ args: process.argv.slice(2), prompt: Buffer.concat(chunks).toString('utf-8') }))",
          "  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '{\"ok\":true}' } }) + '\\n')",
          '})'
        ].join('\n'),
        'utf-8'
      )
      const basePrompt = '连通与契约验证提示词'
      await runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: basePrompt,
        jsonSchema: schema,
        zodSchema: z.any(),
        workDir: dir,
        logPath: join(dir, 'run.log'),
        commandOverride: { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
      })
      const captured = JSON.parse(readFileSync(capturePath, 'utf-8')) as { args: string[]; prompt: string }
      expect(captured.args).toContain('--sandbox')
      expect(captured.args).toContain('read-only')
      expect(captured.args).toContain('-o')
      expect(captured.args).toContain('--json')
      if (expectedPromptMode) {
        expect(captured.args).not.toContain('--output-schema')
        expect(captured.prompt).toContain('[OUTPUT CONTRACT]')
        expect(captured.prompt).toContain(JSON.stringify(schema))
        expect(captured.prompt).toBe(codexContractPrompt(basePrompt, schema))
      } else {
        expect(captured.args).toContain('--output-schema')
        expect(captured.prompt).toBe(basePrompt)
        expect(captured.prompt).not.toContain('[OUTPUT CONTRACT]')
      }
    },
    20_000
  )
})

const APP_SERVER_PREAMBLE = `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const THREAD_ID = 'thread-p0a'
const HANDSHAKE = (msg) => send({ id: msg.id, result: { userAgent: 'tk-money/0.175.0 (darwin; arm64) xterm-256color (tk-money; 1)' } })
`

function commandFor(script: string): { executable: string; prefixArgs: string[]; resolvedPath: string } {
  return { executable: process.execPath, prefixArgs: [script], resolvedPath: script }
}

const ECHO_TURN_SERVER = `${APP_SERVER_PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-' + msg.id
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    send({ method: 'item/completed', params: { threadId: THREAD_ID, turnId, item: { type: 'agentMessage', id: 'm1', text: JSON.stringify(msg.params) } } })
    send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'completed', error: null } } })
  }
})
`

describe('Codex 会话 turn/start 双路径', () => {
  const sessionCases: Array<{ label: string; schema: Record<string, unknown>; promptMode: boolean }> = [
    { label: '合成严格 schema（native）', schema: NATIVE_SYNTHETIC_SCHEMA, promptMode: false },
    { label: 'CONNECTIVITY_INFERENCE_JSON_SCHEMA（native 业务）', schema: CONNECTIVITY_INFERENCE_JSON_SCHEMA, promptMode: false },
    { label: 'CREATIVE_SCRIPT_POLISH_JSON_SCHEMA（native 业务）', schema: CREATIVE_SCRIPT_POLISH_JSON_SCHEMA, promptMode: false },
    { label: 'MANAGER_TURN_JSON_SCHEMA（prompt 业务）', schema: MANAGER_TURN_JSON_SCHEMA, promptMode: true },
    { label: 'GENERIC_DELIVERY_JSON_SCHEMA（prompt 业务）', schema: GENERIC_DELIVERY_JSON_SCHEMA, promptMode: true },
    { label: 'COMPLIANCE_AUDIT_JSON_SCHEMA（prompt 业务）', schema: COMPLIANCE_AUDIT_JSON_SCHEMA, promptMode: true }
  ]

  it.each(sessionCases.map((c) => [c.label, c.schema, c.promptMode] as const))(
    '会话 turn/start：%s',
    async (_label, schema, expectedPromptMode) => {
      expect(requiresPromptSchema(schema)).toBe(expectedPromptMode)
      const dir = makeTempDir('p0a-session-')
      const script = join(dir, 'app-server.mjs')
      writeFileSync(script, ECHO_TURN_SERVER, 'utf-8')
      const session = new CodexAppServerSession({
        workDir: dir,
        logPath: join(dir, 'session.log'),
        commandOverride: commandFor(script)
      })
      try {
        await session.start()
        const res = await session.prompt('会话输出测试', { outputSchema: schema, timeoutMs: 15_000 })
        const params = JSON.parse(res.text) as {
          outputSchema?: Record<string, unknown>
          input: Array<{ type: string; text: string }>
        }
        expect(params.input[0]!.type).toBe('text')
        if (expectedPromptMode) {
          expect(params.outputSchema).toBeUndefined()
          expect('outputSchema' in params).toBe(false)
          expect(params.input[0]!.text).toContain('[OUTPUT CONTRACT]')
          expect(params.input[0]!.text).toContain(JSON.stringify(schema))
          expect(params.input[0]!.text).toBe(codexContractPrompt('会话输出测试', schema))
        } else {
          expect(params.outputSchema).toEqual(schema)
          expect(params.input[0]!.text).toBe('会话输出测试')
          expect(params.input[0]!.text).not.toContain('[OUTPUT CONTRACT]')
        }
      } finally {
        session.close()
        await session.waitForExit()
      }
    },
    25_000
  )
})

function quotaServerScript(mode: string): string {
  return `${APP_SERVER_PREAMBLE}
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    HANDSHAKE(msg)
  } else if (msg.method === 'thread/start') {
    send({ id: msg.id, result: { thread: { id: THREAD_ID } } })
  } else if (msg.method === 'turn/start') {
    const turnId = 'turn-q1'
    const mode = ${JSON.stringify(mode)}
    if (mode === 'rpc-error') {
      send({ id: msg.id, error: { code: -32000, message: "You've hit your usage limit for this period." } })
      return
    }
    send({ id: msg.id, result: { turn: { id: turnId, status: 'inProgress' } } })
    if (mode === 'turn-completed-curly') {
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: 'You’ve hit your usage limit. Try again at 5pm.' } } } })
    } else if (mode === 'error-notification') {
      send({ method: 'error', params: { threadId: THREAD_ID, turnId, willRetry: false, error: { message: "You've hit your usage limit. Upgrade to increase limits." } } })
    } else if (mode === 'error-retry-then-failed') {
      send({ method: 'error', params: { threadId: THREAD_ID, turnId, willRetry: true, error: { message: "You’ve hit your usage limit." } } })
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: "You’ve hit your usage limit." } } } })
    } else if (mode === 'turn-failed-notification') {
      send({ method: 'turn.failed', params: { threadId: THREAD_ID, turnId, error: { message: "You've hit your usage limit." } } })
    } else if (mode === 'non-quota-failure') {
      send({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: turnId, status: 'failed', error: { message: 'Selected model is at capacity' } } } })
    }
  }
})
`
}

describe('Codex 额度错误双车道对齐', () => {
  it('额度 matcher 支持直/弯引号与大小写，中文提示幂等可识别，不误判限流', () => {
    expect(isCodexQuotaExceededMessage("You've hit your usage limit. Try again later.")).toBe(true)
    expect(isCodexQuotaExceededMessage('You’ve hit your usage limit. Try again at 5pm.')).toBe(true)
    expect(isCodexQuotaExceededMessage("Error: YOU'VE HIT YOUR USAGE LIMIT for this account")).toBe(true)
    expect(isCodexQuotaExceededMessage(CODEX_QUOTA_EXCEEDED_HINT)).toBe(true)
    expect(isCodexQuotaExceededMessage("You've hit your rate limit. Please retry in 30s.")).toBe(false)
    expect(isCodexQuotaExceededMessage('Selected model is at capacity')).toBe(false)
    const err = codexQuotaExceededError("You’ve hit your usage limit. Try again at 5pm.")
    expect(err).toBeInstanceOf(Error)
    expect(err.message.startsWith(CODEX_QUOTA_EXCEEDED_HINT)).toBe(true)
    expect(err.message).toContain('You’ve hit your usage limit. Try again at 5pm.')
  })

  it.each([
    ['turn/completed status=failed（弯引号）', 'turn-completed-curly'],
    ['error 通知 willRetry=false（直引号）', 'error-notification'],
    ['error 通知 willRetry=true 后 turn/completed failed', 'error-retry-then-failed'],
    ['turn.failed 通知', 'turn-failed-notification'],
    ['turn/start JSON-RPC error 响应', 'rpc-error']
  ])('会话额度错误路径：%s → 与一次性车道中文提示一致并保留原始信息', async (_label, mode) => {
    const dir = makeTempDir('p0a-quota-session-')
    const script = join(dir, 'app-server.mjs')
    writeFileSync(script, quotaServerScript(mode), 'utf-8')
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'session.log'),
      commandOverride: commandFor(script)
    })
    let caught: unknown
    try {
      await session.start()
      try {
        await session.prompt('触发额度', { timeoutMs: 15_000 })
      } catch (error) {
        caught = error
      }
    } finally {
      session.close()
      await session.waitForExit()
    }
    expect(caught).toBeInstanceOf(Error)
    const message = (caught as Error).message
    expect(message).toContain(CODEX_QUOTA_EXCEEDED_HINT)
    expect(message).toContain('usage limit')
    expect(isCodexQuotaExceededMessage(message)).toBe(true)
  }, 25_000)

  it('一次性车道与会话车道额度提示文本完全一致，非额度错误原样抛出', async () => {
    const dir = makeTempDir('p0a-quota-cli-')
    const cliScript = join(dir, 'fake-codex-quota.mjs')
    writeFileSync(
      cliScript,
      [
        'process.stdin.resume()',
        "process.stdin.on('end', () => {",
        "  console.error('WARNING: approval policy')",
        "  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: \"You've hit your usage limit. CLI raw detail.\" } }) + '\\n')",
        '  process.exitCode = 1',
        '})'
      ].join('\n'),
      'utf-8'
    )
    let cliError: unknown
    try {
      await runStructuredCli({
        runtimeId: 'cli_codex',
        prompt: 'test quota',
        jsonSchema: CONNECTIVITY_INFERENCE_JSON_SCHEMA,
        zodSchema: z.object({ ok: z.boolean() }),
        workDir: join(dir, 'cli-work'),
        logPath: join(dir, 'cli.log'),
        commandOverride: commandFor(cliScript)
      })
    } catch (error) {
      cliError = error
    }
    expect(cliError).toBeInstanceOf(Error)
    const cliMessage = (cliError as Error).message
    expect(cliMessage.startsWith(`${CODEX_QUOTA_EXCEEDED_HINT}\n原始错误：`)).toBe(true)
    expect(cliMessage).toContain("You've hit your usage limit. CLI raw detail.")
    expect(readAttachedEngineFailure(cliError)?.kind).toBe('quota_exhausted')

    const script = join(dir, 'app-server.mjs')
    writeFileSync(script, quotaServerScript('turn-completed-curly'), 'utf-8')
    const session = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'session.log'),
      commandOverride: commandFor(script)
    })
    let sessionMessage = ''
    try {
      await session.start()
      try {
        await session.prompt('hi', { timeoutMs: 15_000 })
      } catch (error) {
        sessionMessage = (error as Error).message
      }
    } finally {
      session.close()
      await session.waitForExit()
    }
    expect(sessionMessage.startsWith(`${CODEX_QUOTA_EXCEEDED_HINT}\n原始错误：`)).toBe(true)

    // 非额度失败保持原样透传，不套额度提示
    const plainScript = join(dir, 'app-server-plain.mjs')
    writeFileSync(plainScript, quotaServerScript('non-quota-failure'), 'utf-8')
    const plainSession = new CodexAppServerSession({
      workDir: dir,
      logPath: join(dir, 'plain.log'),
      commandOverride: commandFor(plainScript)
    })
    let plainError: unknown
    try {
      await plainSession.start()
      try {
        await plainSession.prompt('hi', { timeoutMs: 15_000 })
      } catch (error) {
        plainError = error
      }
    } finally {
      plainSession.close()
      await plainSession.waitForExit()
    }
    expect(plainError).toBeInstanceOf(Error)
    expect((plainError as Error).message).toBe('Selected model is at capacity')
    expect(existsSync(dir)).toBe(true)
  }, 25_000)
})
