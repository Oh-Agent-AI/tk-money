/**
 * 按契约的字段形状生成 Zod Schema（TK-Money V1.3 · INT-12）。
 *
 * 模型输出先过 Zod 做结构校验；这里的 Schema 不再手写，而是从
 * shared/execution-contract.ts 的形状生成，与 JSON Schema、宿主严格解析同源。
 *
 * 分层：Zod 只拦结构与类型（必填、多余字段、数组/对象嵌套、字符串/数字/布尔），
 * 枚举取值与数值范围交给 parseProposedExecution——这样三个入口对「未知执行器」
 * 「预算越界」都报同一个 EXECUTION_CONTRACT_INVALID 和字段路径，而不是在 Zod 层
 * 变成一条通用 INVALID_SCHEMA，Manager 也不会因为一个字段中止整个回合。
 */
import { z } from 'zod'
import {
  isContractFieldOptional,
  PROPOSED_EXECUTION_SHAPE,
  type ContractField,
  type ContractObjectShape
} from '../shared/execution-contract'
import type { TaskExecution } from '../shared/contracts'

function fieldToZod(field: ContractField): z.ZodTypeAny {
  let schema: z.ZodTypeAny
  switch (field.kind) {
    // 取值集合与数值范围由严格解析判定；这里只确认是字符串 / 数字
    case 'enum':
    case 'string':
      schema = z.string()
      break
    case 'integer':
    case 'number':
      schema = z.number()
      break
    case 'boolean':
      schema = z.boolean()
      break
    case 'scalar':
      schema = z.union([z.string(), z.number(), z.boolean()])
      break
    case 'string_array':
      schema = z.array(z.string())
      break
    case 'object':
      schema = objectToZod(field.shape)
      break
    case 'record':
      // 键名（Kit 输入端口名）由宿主按目录核对；Zod 只确认值的结构
      schema = z.record(z.string(), fieldToZod(field.value))
      break
    case 'object_array':
      schema = z.array(objectToZod(field.shape))
      break
  }
  return field.nullable === true ? schema.nullable() : schema
}

function objectToZod(shape: ContractObjectShape): z.ZodObject<z.ZodRawShape> {
  const fields: z.ZodRawShape = {}
  for (const [key, field] of Object.entries(shape.fields)) {
    const schema = fieldToZod(field)
    fields[key] = isContractFieldOptional(shape, key) ? schema.optional() : schema
  }
  return z.object(fields).strict()
}

/** 由字段形状生成严格对象 Schema；T 是宿主侧的类型，由调用方注明以便嵌入其他 Schema。 */
export function zodFromContractShape<T = unknown>(shape: ContractObjectShape): z.ZodType<T> {
  return objectToZod(shape) as unknown as z.ZodType<T>
}

/** 模型提案里的 execution；与 parseProposedExecution、输出的 JSON Schema 同源。 */
export function proposedExecutionZod(): z.ZodType<TaskExecution> {
  return zodFromContractShape<TaskExecution>(PROPOSED_EXECUTION_SHAPE)
}
