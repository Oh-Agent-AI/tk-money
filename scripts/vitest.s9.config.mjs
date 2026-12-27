import { defineConfig } from 'vitest/config'

export default defineConfig({
  root: new URL('..', import.meta.url).pathname,
  test: {
    environment: 'node',
    include: ['scripts/engine-remediation-s9-replay.test.ts'],
    fileParallelism: false
  }
})
