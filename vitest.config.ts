import { resolve } from 'node:path'
import { configDefaults, defineConfig } from 'vitest/config'
import { SERIAL_TEST_FILES } from './scripts/serial-test-files.mjs'

// 完整 `pnpm test` 走 scripts/run-tests.mjs：主套件并行，ffmpeg/libx264 相关文件在主套件结束后单独串行，
// 避免多个 x264 进程并发抢不到线程；同时把其余 400+ 个 SQLite/mock 测试的墙钟时间压下来。
// 直接调用 vitest（非 run-tests.mjs）默认也只跑主套件并排除媒体名单；需要跑全量请统一用 `pnpm test`。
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
      phase === 'main' || phase === undefined
        ? [...configDefaults.exclude, ...SERIAL_TEST_FILES]
        : [...configDefaults.exclude],
    fileParallelism: phase !== 'serial-media',
    maxWorkers: phase === 'serial-media' ? 1 : 4
  }
})
