import { availableParallelism } from 'node:os'
import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import { SERIAL_TEST_FILES } from './scripts/serial-test-files.mjs'

// 完整 `pnpm test` 走 scripts/run-tests.mjs：主套件并行，ffmpeg/libx264 相关文件在主套件结束后单独串行，
// 避免多个 x264 进程并发抢不到线程；同时把其余 400+ 个 SQLite/mock 测试的墙钟时间压下来。
// 直接调用或带筛选参数时保留全部候选文件，串行执行以免媒体测试并发。
const phase = process.env.TK_MONEY_TEST_PHASE

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared'),
      '@renderer': resolve(__dirname, 'src/renderer/src')
    }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    exclude:
      phase === 'main'
        ? [...configDefaults.exclude, ...SERIAL_TEST_FILES]
        : [...configDefaults.exclude],
    fileParallelism: phase === 'main',
    // 主套件并行度：Windows 上 SQLite 迁移夹具会抢磁盘与杀毒软件文件句柄，固定 2 个 worker；
    // POSIX 保留 4。慢用例由下面的 testTimeout 兜住，不靠压并行度掩盖。
    maxWorkers: phase === 'main' ? Math.min(process.platform === 'win32' ? 2 : 4, availableParallelism()) : 1,
    // 并行主套件与串行媒体组给 120s：4 核机器上实测单个用例最慢 74.4s（92 个 ≥5s、23 个 ≥10s），
    // 默认 5s 会把「只是慢」误判成失败。带参数的单文件调试仍用默认 5s，便于快速暴露真实卡死；
    // 无保护的长等待由 scripts/check-test-timeouts.mjs 静态拦截。
    testTimeout: phase === 'main' || phase === 'serial-media' ? 120_000 : 5_000
  }
})
