/**
 * Manager 失败分类用到的结构化事实。
 * 实现已上移到 src/shared/engine-failure.ts（供 shared 分类器与 utility 共用），这里保持既有导入路径兼容。
 */
export {
  readManagerFailureFacts,
  type ManagerFailureFacts
} from '../../shared/engine-failure'
