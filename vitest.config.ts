import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@shared': resolve(__dirname, 'src/shared')
    }
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    // Several suites shell out to ffmpeg/libx264. Running them in parallel makes
    // x264 fail to spawn threads under load, which shows up as flaky failures
    // unrelated to the code under test. Keep files serial.
    fileParallelism: false
  }
})
