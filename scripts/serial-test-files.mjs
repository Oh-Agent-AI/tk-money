/**
 * 必须与并行主测试套件隔离、单独串行执行的测试文件（POSIX 相对仓库根路径）。
 *
 * 原因：含 ffmpeg / libx264 的用例若多个进程同时编码，x264 抢不到线程会偶发失败。
 * scripts/run-tests.mjs 先并行跑其余测试文件（`TK_MONEY_TEST_PHASE=main`），全部结束后再单独串行跑这份名单。
 * 由 scripts/check-parallel-test-split.mjs 在每次 pnpm test 前强制校验：
 * 任何内容提到 ffmpeg / ffprobe / libx264 的 *.test.ts 文件都必须在本名单中（哪怕只是字符串提及，宁可多串行几秒也不漏进并行组）。
 */
export const SERIAL_TEST_FILES = [
  'src/renderer/src/components/chat/chat-helpers.test.ts',
  'src/utility/__tests__/asset-import-copy.test.ts',
  'src/utility/__tests__/board-and-lifecycle.test.ts',
  'src/utility/__tests__/core-03-generic-executor.test.ts',
  'src/utility/__tests__/core-04-content-packages.test.ts',
  'src/utility/__tests__/core-08-pilot-rehearsal.test.ts',
  'src/utility/__tests__/cost-reservation-bridge.test.ts',
  'src/utility/__tests__/execution-contract.test.ts',
  'src/utility/__tests__/executor-and-versioning.test.ts',
  'src/utility/__tests__/replication-pipeline.test.ts',
  'src/utility/__tests__/runtime-executor-integration.test.ts',
  'src/utility/__tests__/skills-and-tools.test.ts'
]
