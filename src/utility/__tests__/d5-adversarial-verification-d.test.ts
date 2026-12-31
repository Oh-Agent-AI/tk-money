import { describe, expect, it } from 'vitest'
import {
  D5_MAX_STEPS,
  generateD5Trace,
  replayD5Trace
} from './helpers/d5-adversarial-verification-d'

describe('D5 work package D bounded adversarial verification', () => {
  it.each([0, 0x5d, 0xd5d5d5d5])('checks production SQLite with seed %i', async (seed) => {
    await replayD5Trace(generateD5Trace(seed))
  }, 10_000)

  it('replays the first failing prefix with the injected negative oracle', async () => {
    const seed = 0x5d
    const trace = generateD5Trace(seed, 'inject-duplicate-observation')
    const steps = (JSON.parse(trace) as { steps: string[] }).steps
    const step = steps.indexOf('retry-delivery') + 1
    const prefix = JSON.stringify({
      version: 1, seed, oracle: 'inject-duplicate-observation', steps: steps.slice(0, step)
    })
    const failure = `D5 DUPLICATE_OR_MISSING_DISPATCH at step ${step} replay=${prefix}`

    await expect(replayD5Trace(trace)).rejects.toThrow(failure)
    await expect(replayD5Trace(prefix)).rejects.toThrow(failure)
    await replayD5Trace(prefix.replace('inject-duplicate-observation', 'normal'))
  }, 20_000)

  it('generates stable schedules with distinct interleavings', () => {
    const trace = generateD5Trace(0x5d)
    const steps = (JSON.parse(trace) as { steps: string[] }).steps
    expect(generateD5Trace(0x5d)).toBe(trace)
    expect(steps).toHaveLength(D5_MAX_STEPS)
    expect((JSON.parse(generateD5Trace(0xd5d5d5d5)) as { steps: string[] }).steps).not.toEqual(steps)
  })

  it('rejects malformed and out-of-bounds traces', async () => {
    const invalid: unknown[] = [
      null,
      { version: 2, seed: 0, oracle: 'normal', steps: ['patch'] },
      { version: 1, seed: -1, oracle: 'normal', steps: ['patch'] },
      { version: 1, seed: 0, oracle: 'unknown', steps: ['patch'] },
      { version: 1, seed: 0, oracle: 'normal', steps: [] },
      { version: 1, seed: 0, oracle: 'normal', steps: ['unknown'] },
      { version: 1, seed: 0, oracle: 'normal', steps: ['claim'] },
      { version: 1, seed: 0, oracle: 'normal', steps: ['patch'], extra: true },
      { version: 1, seed: 0, oracle: 'normal', steps: Array(D5_MAX_STEPS + 1).fill('patch') }
    ]
    for (const input of ['{', ' '.repeat(1025), ...invalid.map((value) => JSON.stringify(value))]) {
      await expect(replayD5Trace(input)).rejects.toThrow('D5_INVALID_TRACE')
    }
  })

  const explicitReplay = process.env.TK_D5_D_REPLAY
  if (explicitReplay !== undefined) {
    it('replays TK_D5_D_REPLAY', async () => {
      await replayD5Trace(explicitReplay)
    }, 10_000)
  }
})
