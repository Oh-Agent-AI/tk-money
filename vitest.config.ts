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
    // Windows SQLite migration fixtures contend for disk and antivirus file handles;
    // keep two independent workers, without increasing test timeouts or changing assertions.
    maxWorkers: phase === 'main' ? Math.min(process.platform === 'win32' ? 2 : 4, availableParallelism()) : 1
  }
})
