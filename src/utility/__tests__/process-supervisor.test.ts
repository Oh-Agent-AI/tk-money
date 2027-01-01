import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createSessionProcessSupervisor,
  killProcessGroupSync,
  supervisorVerdictToAgentStopResult
} from '../runtime/process-supervisor'
import { isProcessAlive, killProcessTree } from '../runtime/run-controller'

const spawnedPids = new Set<number>()
const tempDirs: string[] = []

function spawnNode(script: string, extraArgs: string[] = []): ChildProcess {
  const child = spawn(process.execPath, ['-e', script, ...extraArgs], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32'
  })
  if (child.pid) spawnedPids.add(child.pid)
  return child
}

function waitChildExit(child: ChildProcess, timeoutMs = 4_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`child ${child.pid} did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      child.off('exit', onExit)
    }
    const onExit = (): void => {
      cleanup()
      resolve()
    }
    child.once('exit', onExit)
  })
}

async function waitUntil(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!cond() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25))
  }
  if (!cond()) throw new Error('waitUntil timed out')
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-p5-sup-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const pid of [...spawnedPids]) {
    try {
      if (isProcessAlive(pid)) {
        killProcessTree(pid)
        killProcessGroupSync(pid)
      }
    } catch {
      // ignore
    }
    spawnedPids.delete(pid)
  }
  await new Promise((r) => setTimeout(r, 50))
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('process-supervisor', () => {
  it('stop() 先结束 stdin/SIGTERM 回收协作子进程，treeCleared=true 且可映射 confirmed AgentStopResult', async () => {
    let ready = false
    const child = spawnNode(
      'process.stdin.resume(); process.stdin.on("end", () => process.exit(0)); process.on("SIGTERM", () => process.exit(0)); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'
    )
    child.stdout?.on('data', (c) => {
      if (String(c).includes('READY')) ready = true
    })
    await waitUntil(() => ready)
    const sup = createSessionProcessSupervisor(child, {
      label: 'cooperative-test',
      gracefulMs: 800,
      sigkillWaitMs: 1_000,
      // 确认窗口给足：Windows 上核对进程树要枚举一次进程表（空闲约 1.3s，繁忙时更久），
      // 窗口太短会把「已清空」判成 unknown。正常路径下根进程一退出就提前结束，不会白等。
      exitWaitMs: 6_000
    })
    const verdict = await sup.stop('unit-test')
    expect(verdict.rootExited).toBe(true)
    expect(verdict.treeCleared).toBe(true)
    expect(verdict.outcome).toBe('cancelled')
    // 协作退出码只在 POSIX 上成立：Windows 没有可捕获的 SIGTERM（child.kill 走 TerminateProcess，
    // 默认终止阶段是 taskkill /T /F 强杀），子进程没有机会自己以 0 退出。
    // Windows 上只核验根进程确实被回收、进程树清空与判决映射。
    if (process.platform !== 'win32') expect(verdict.exitCode).toBe(0)
    expect(sup.verdict()).toEqual(verdict)

    const mapped = supervisorVerdictToAgentStopResult(verdict)
    expect(mapped).toMatchObject({
      outcome: 'stopped',
      scope: 'process',
      confirmed: true,
      mechanism: 'process_tree',
      descendants: 'isolated',
      processExited: true
    })
    sup.dispose()
    sup.dispose()
  }, 30_000)

  it('忽略 SIGTERM 的根进程与同组孙进程经 gracefulMs 后升级 SIGKILL 全部回收', async () => {
    const dir = makeTempDir()
    const pidFile = join(dir, 'grandchild.pid')
    const grandchildScript =
      'process.on("SIGTERM",()=>{}); ' +
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ` +
      'setInterval(()=>{},1000);'
    const rootScript = [
      "const { spawn } = require('node:child_process');",
      `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });`,
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);'
    ].join('\n')

    const child = spawnNode(rootScript)
    await waitUntil(
      () => existsSync(pidFile) && readFileSync(pidFile, 'utf-8').length > 0
    )
    const grandchildPid = Number(readFileSync(pidFile, 'utf-8').trim())
    expect(Number.isInteger(grandchildPid)).toBe(true)
    spawnedPids.add(grandchildPid)
    expect(isProcessAlive(grandchildPid)).toBe(true)

    const sup = createSessionProcessSupervisor(child, {
      label: 'stubborn-test',
      gracefulMs: 150,
      sigkillWaitMs: 2_500,
      // 同上：给进程表枚举留足窗口（Windows 空闲约 1.3s、繁忙 2.6s 起）
      exitWaitMs: 6_000
    })
    const started = Date.now()
    const verdict = await sup.stop('sigkill-escalation')
    const elapsed = Date.now() - started

    expect(verdict.detail).toContain('SIGKILL')
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(verdict.rootExited).toBe(true)
    expect(verdict.treeCleared).toBe(true)
    expect(verdict.outcome).toBe('cancelled')
    await waitUntil(() => !isProcessAlive(grandchildPid), 2_000)
    expect(isProcessAlive(grandchildPid)).toBe(false)
    sup.dispose()
  }, 30_000)

  it('stop() 幂等：并发多次调用返回同一个 Promise 引用与同一结果', async () => {
    const child = spawnNode('setInterval(() => {}, 1000);')
    await waitUntil(() => child.pid !== undefined && isProcessAlive(child.pid))
    const sup = createSessionProcessSupervisor(child, { gracefulMs: 300 })
    const p1 = sup.stop('first')
    const p2 = sup.stop('second')
    expect(p1).toBe(p2)
    const [v1, v2] = await Promise.all([p1, p2])
    expect(v1).toEqual(v2)
    const p3 = sup.stop('third')
    expect(p3).toBe(p1)
    sup.dispose()
  })

  it('子进程自行退出后清理监听器；事后 stop() 不进入长宽限且不强杀，注入的 killTree 不被调用', async () => {
    const child = spawnNode('setTimeout(() => process.exit(3), 40);')
    const killTreeSpy = vi.fn()
    // gracefulMs 故意放得很大：只要事后 stop() 误入宽限期，耗时就会远超下面的预算，
    // 「不进入长宽限」因此仍然测得出来，同时预算能容下 Windows 上必然发生的一次进程表枚举。
    const sup = createSessionProcessSupervisor(child, {
      gracefulMs: 30_000,
      exitWaitMs: 6_000,
      killTree: killTreeSpy
    })
    await waitChildExit(child)
    await new Promise((r) => setTimeout(r, 20))

    const t0 = Date.now()
    const verdict = await sup.stop('after-self-exit')
    // Windows 上核对进程树要靠 PowerShell 枚举进程表（实测 1.8~3.4s），POSIX 用 ps 只要几十毫秒。
    const budget = process.platform === 'win32' ? 15_000 : 1_500
    expect(Date.now() - t0).toBeLessThan(budget)
    expect(verdict.detail).toContain('未需 SIGKILL')
    expect(verdict.rootExited).toBe(true)
    expect(verdict.exitCode).toBe(3)
    // 枚举超时时 supervisor 按设计返回 null（无法可靠核对，绝不谎报 true），与「确认还有后代存活」的 false 不同：
    // Windows 只要求没有确认到存活后代，POSIX 仍要求确认清空。
    if (process.platform === 'win32') expect(verdict.treeCleared).not.toBe(false)
    else expect(verdict.treeCleared).toBe(true)
    expect(killTreeSpy).not.toHaveBeenCalled()
    sup.dispose()
  }, 60_000)

  it('attachExitCleanup 注册/摘除宿主 exit 监听正确，killProcessGroupSync 同步杀掉目标进程组', async () => {
    const baselineExitListeners = process.listenerCount('exit')
    const child = spawnNode('setInterval(() => {}, 1000);')
    await waitUntil(() => child.pid !== undefined && isProcessAlive(child.pid))
    const sup = createSessionProcessSupervisor(child, { gracefulMs: 200 })
    const detach = sup.attachExitCleanup()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1)
    expect(sup.attachExitCleanup()).toBe(detach)
    detach()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)

    const detach2 = sup.attachExitCleanup()
    expect(detach2).toBeDefined()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners + 1)
    sup.dispose()
    expect(process.listenerCount('exit')).toBe(baselineExitListeners)

    if (child.pid && process.platform !== 'win32') {
      const exited = waitChildExit(child, 3_000)
      killProcessGroupSync(child.pid)
      await exited
      expect(child.signalCode).toBe('SIGKILL')
    }
  })

  it('watchParentLiveness 在指定宿主 PID 死亡后自动停止被监管子进程', async () => {
    const fakeOwner = spawnNode('setTimeout(() => process.exit(0), 50);')
    await new Promise((r) => fakeOwner.once('spawn', r))
    const child = spawnNode('setInterval(() => {}, 1000);')
    await waitUntil(() => child.pid !== undefined && isProcessAlive(child.pid))

    const sup = createSessionProcessSupervisor(child, { gracefulMs: 300, sigkillWaitMs: 1_500 })
    const stopWatch = sup.watchParentLiveness({ intervalMs: 30, parentPid: fakeOwner.pid! })
    const exited = waitChildExit(child, 4_000)
    await exited
    expect(stopWatch).toBeTypeOf('function')
    const verdict = await sup.stop()
    expect(verdict.rootExited).toBe(true)
    sup.dispose()
  })

  it('支持注入自定义 killTree 走 SIGKILL 阶段', async () => {
    let ready = false
    const child = spawnNode(
      'process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);'
    )
    child.stdout?.on('data', (c) => {
      if (String(c).includes('READY')) ready = true
    })
    await waitUntil(() => ready)
    if (process.platform === 'win32') {
      // Windows 的 child.kill(SIGTERM) 实际直接终止根，不能模拟拒绝 POSIX SIGTERM。
      // 仅在本测试压住第一阶段，为真实自定义 killTree 确定性保留一个存活子进程。
      const originalKill = child.kill.bind(child)
      vi.spyOn(child, 'kill').mockImplementation((signal) =>
        signal === 'SIGTERM' ? true : originalKill(signal))
    }
    let calledWith: number | null = null
    const sup = createSessionProcessSupervisor(child, {
      gracefulMs: 60,
      sigkillWaitMs: 2_000,
      // 同上：给进程表枚举留足窗口（Windows 空闲约 1.3s、繁忙 2.6s 起）
      exitWaitMs: 6_000,
      killTree: (pid) => {
        calledWith = pid
        killProcessGroupSync(pid)
      }
    })
    const verdict = await sup.stop('custom-killtree')
    expect(calledWith).toBe(child.pid)
    expect(verdict.rootExited).toBe(true)
    expect(verdict.treeCleared).toBe(true)
    sup.dispose()
  }, 30_000)
})
