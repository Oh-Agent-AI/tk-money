import { describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { decodeModelFormat } from '../workflow/format-codec'
import { packBytesHash } from '../workflow/pack-manifest'
import { compilePackSchema, packSchemaPrompt } from '../workflow/pack-schema'
import { canonicalJson } from '../workflow/canonical'
import { bindIndependentReviewer } from '../workflow/reviewer-policy'

const scope = { projectId: 'project', runId: 'run', nodeId: 'review', candidateHash: 'e'.repeat(64) }
const binding: RuntimeBinding = {
  agentRole: 'compliance', runtimeId: 'cli_codex', modelOverride: 'reviewer',
  endpointId: 'endpoint', mediaRuntimeId: null, enableAiMediaGen: false, scope: 'project', updatedAt: 'time'
}
const author = { sessionId: 'author-session', nativeSessionId: 'author-native', role: 'creative', modelUsed: 'writer' } as const
const session = {
  id: 'review-session', projectId: 'project', nativeSessionId: 'review-native',
  agentRole: binding.agentRole, runtimeId: binding.runtimeId, modelOverride: binding.modelOverride, endpointId: 'endpoint'
}
const schema = Buffer.from(JSON.stringify({
  type: 'object', additionalProperties: false, required: ['result', 'evidence'],
  properties: {
    result: { type: 'string', enum: ['supported', 'unsupported', 'unknown'] },
    evidence: { type: 'array', maxItems: 8, items: { type: 'string' } }
  }
}))

describe('Independent reviewer policy', () => {
  it('pins project role, runtime, model, endpoint, candidate and a distinct observed session', () => {
    const policy = bindIndependentReviewer(scope, 'compliance', binding, author, true)
    const dispatched = policy.verifyDispatch(scope, binding, session)
    expect(dispatched.verifyResult(scope, binding, session, 'reviewer')).toMatchObject({
      sessionId: session.id, modelUsed: 'reviewer', distinctModel: true
    })
    expect(() => dispatched.verifyResult(scope, binding, session)).toThrow('PACK_REVIEWER_MODEL_CHANGED')
    expect(() => dispatched.verifyResult(scope, binding, session, 'backup')).toThrow('PACK_REVIEWER_MODEL_CHANGED')
    expect(() => dispatched.verifyResult(scope, binding, { ...session, id: 'replacement' }, 'reviewer'))
      .toThrow('PACK_REVIEWER_ROUTE_CHANGED')
    expect(() => policy.verifyDispatch({ ...scope, candidateHash: 'f'.repeat(64) }, binding, session))
      .toThrow('PACK_REVIEWER_ROUTE_CHANGED')
    expect(() => policy.verifyDispatch(scope, { ...binding, updatedAt: 'new' }, session))
      .toThrow('PACK_REVIEWER_ROUTE_CHANGED')
    for (const change of [
      { id: author.sessionId }, { nativeSessionId: author.nativeSessionId }, { projectId: 'other' },
      { endpointId: 'fallback' }, { agentRole: 'creative' as const }
    ]) {
      expect(() => policy.verifyDispatch(scope, binding, { ...session, ...change })).toThrow('PACK_REVIEWER_ROUTE_CHANGED')
    }
  })

  it('rejects global defaults and records the weaker claim when only sessions differ', () => {
    const sameModel = { ...author, modelUsed: 'reviewer' }
    expect(() => bindIndependentReviewer(scope, 'compliance', { ...binding, scope: 'global' }, author, true))
      .toThrow('PACK_REVIEWER_BINDING_REQUIRED')
    expect(() => bindIndependentReviewer(scope, 'compliance', binding, sameModel, true))
      .toThrow('PACK_REVIEWER_BINDING_REQUIRED')
    expect(bindIndependentReviewer(scope, 'compliance', binding, sameModel, false)
      .verifyDispatch(scope, binding, session).verifyResult(scope, binding, session, 'reviewer')).toMatchObject({ distinctModel: false })
  })
})

describe('Host-owned Pack schema prompt', () => {
  it('generates only a schema-valid type placeholder from a generic flat string object', () => {
    const modelSchema = { type: 'object', properties: {
      arbitraryField: {type:'string'}, secondField: {type:'string'}
    }, required:['arbitraryField','secondField'],additionalProperties:false }
    const bytes=Buffer.from(JSON.stringify(modelSchema))
    const contract=packSchemaPrompt(bytes)
    expect(contract.schemaSha256).toBe(packBytesHash(bytes))
    expect(contract.schemaJson).toBe(canonicalJson(modelSchema))
    expect(contract.exampleJson).toBeDefined()
    expect(Object.keys(JSON.parse(contract.exampleJson!)).sort()).toEqual(['arbitraryField','secondField'])
    expect(compilePackSchema(bytes).safeParse(JSON.parse(contract.exampleJson!)).success).toBe(true)
    expect(contract.exampleJson).not.toContain('facts')
    expect(Object.isFrozen(contract)).toBe(true)
  })

  it('uses canonical schema only for enum, nested or non-string types; no decisions fabricated', () => {
    expect(packSchemaPrompt(schema)).toMatchObject({schemaSha256:packBytesHash(schema),schemaJson:canonicalJson(JSON.parse(schema.toString()))})
    expect(packSchemaPrompt(schema).exampleJson).toBeUndefined()
    const nested=Buffer.from(JSON.stringify({type:'object',properties:{
      review:{type:'object',properties:{pass:{type:'boolean'}},required:['pass'],additionalProperties:false},
      count:{type:'integer'}, values:{type:'array',maxItems:2,items:{type:'number'}}
    },required:['review','count','values'],additionalProperties:false}))
    expect(packSchemaPrompt(nested).exampleJson).toBeUndefined()
    expect(packSchemaPrompt(nested).schemaJson).toBe(canonicalJson(JSON.parse(nested.toString())))
  })

  it.each(['{"arbitraryField":null}', '{"arbitraryField":["x"]}', '["x"]',
    '{"arbitraryField":"x","unknownField":"y"}','{}'])('keeps strict shape validation for %s', raw => {
    const bytes=Buffer.from('{"type":"object","properties":{"arbitraryField":{"type":"string"}},"required":["arbitraryField"],"additionalProperties":false}')
    expect(packSchemaPrompt(bytes).exampleJson).toBeDefined()
    expect(decodeModelFormat('fenced-json@1',raw,bytes).ok).toBe(false)
  })
})
describe('Model wire codec', () => {
  it('retains raw hash and scope of the only supported repair', () => {
    const payload = '{"result":"unknown","evidence":[]}'
    const raw = ['```json', payload, '```'].join('\n')
    expect(decodeModelFormat('fenced-json@1', raw, schema)).toEqual({
      ok: true, value: { result: 'unknown', evidence: [] }, evidence: {
        codec: 'fenced-json@1', raw, rawHash: packBytesHash(Buffer.from(raw)),
        payloadHash: packBytesHash(Buffer.from(payload)), repairs: ['removed-enclosing-json-fence']
      }
    })
    expect(decodeModelFormat('json@1', raw, schema).ok).toBe(false)
  })

  it.each([
    '{"result":"supported"}', '{"result":"unknown","result":"supported","evidence":[]}',
    '{"result":"unknown","evidence":[],"pass":true}', '{"result":"unknown","evidence":[],}',
    'I reviewed this: {"result":"supported","evidence":[]}'
  ])('retains rejected raw data without adding or changing fields', (raw) => {
    expect(decodeModelFormat('fenced-json@1', raw, schema)).toMatchObject({
      ok: false, evidence: { raw, rawHash: packBytesHash(Buffer.from(raw)), repairs: [] }
    })
  })

  it.each([{ $ref: 'remote-schema' }, { type: 'string', pattern: '(a+)+' }, { type: 'number', default: 0 }])(
    'refuses unsupported schema behavior at registration', (definition) => {
      expect(() => compilePackSchema(Buffer.from(JSON.stringify(definition)))).toThrow()
    }
  )
})
