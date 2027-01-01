/** Test-only external Pack CPython protocol.
 * CPython -I ignores PYTHONUTF8/PYTHONIOENCODING; Windows piped stdio can use
 * the system ANSI code page rather than the Pack's required UTF-8 wire format.
 * Explicit command-line UTF-8 mode keeps the approved script bytes unchanged.
 * This is a local interpreter fixture, not the production isolated launcher.
 */
export const PACK_FIXTURE_PYTHON_ARGS = ['-I', '-X', 'utf8', '-B', '-c'] as const
export const packFixturePythonEnv = () => ({PATH:process.env.PATH,SystemRoot:process.env.SystemRoot})
