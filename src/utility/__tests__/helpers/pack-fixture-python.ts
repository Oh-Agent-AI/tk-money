import { setImmediate as nextIoTurn } from 'node:timers/promises'

/** Test-only external Pack CPython protocol.
 * CPython -I ignores PYTHONUTF8/PYTHONIOENCODING; Windows piped stdio can use
 * the system ANSI code page rather than the Pack's required UTF-8 wire format.
 * Explicit command-line UTF-8 mode keeps the approved script bytes unchanged.
 * This is a local interpreter fixture, not the production isolated launcher.
 */
export const PACK_FIXTURE_PYTHON_ARGS = ['-I', '-X', 'utf8', '-B', '-c'] as const
export const packFixturePythonEnv = () => ({PATH:process.env.PATH,SystemRoot:process.env.SystemRoot})

// Vitest's worker task-update RPC must consume replies on the event loop.
// A chain of async tests using spawnSync/SQLite/FS can otherwise run only
// microtasks for the entire file, despite each individual test being short.
// Yield to the poll/check phases without sleeping or changing any deadline.
export async function yieldPackFixtureIO(): Promise<void> {
  await nextIoTurn()
}
