import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { fork } = vi.hoisted(() => ({ fork: vi.fn() }))
vi.mock('electron', () => ({ utilityProcess: { fork } }))

import { UtilityBridge } from '../utility-bridge'

describe('UtilityBridge DSH resource environment', () => {
  beforeEach(() => {
    fork.mockReset()
    fork.mockReturnValue(Object.assign(new EventEmitter(), { pid: 123 }))
  })

  it('passes the runtime root and shared Node executable to the utility process', () => {
    const bridge = new UtilityBridge({
      utilityPath: '/app/out/main/utility.js',
      dataDir: '/data',
      skillsDir: '/app/skills',
      packagedResources: '/resources',
      dshRuntimeDir: '/resources/dsh-runtime',
      dshNodeExecutable: '/resources/node/bin/node'
    })

    bridge.start()

    expect(fork).toHaveBeenCalledWith('/app/out/main/utility.js', [], {
      env: expect.objectContaining({
        ADE_DATA_DIR: '/data',
        ADE_SKILLS_DIR: '/app/skills',
        ADE_PACKAGED_RESOURCES: '/resources',
        ADE_DSH_RUNTIME_DIR: '/resources/dsh-runtime',
        ADE_DSH_NODE_EXECUTABLE: '/resources/node/bin/node'
      }),
      serviceName: 'tk-money-utility',
      stdio: 'pipe'
    })
  })
})
