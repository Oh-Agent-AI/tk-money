import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The pinned Codex adapter launches a single native executable, not a shell.
 * POSIX can run the original shebang fixture; Windows needs a small native
 * forwarding launcher. Compile only in test temp directories using Windows'
 * bundled .NET Framework C# compiler. No shell and no production fallback.
 */
export function nativeCodexFixture(script: string): string {
  if (process.platform !== 'win32') return script
  const exe = script + '.exe'
  if (existsSync(exe)) return exe
  const compiler = ['Framework64', 'Framework'].map((folder) =>
    join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', folder, 'v4.0.30319', 'csc.exe')
  ).find(existsSync)
  if (!compiler) throw new Error('Windows Codex fixture needs the Windows .NET Framework compiler')
  const source = script + '.launcher.cs'
  // Every fixture uses Node, read/write the inherited pipes directly, and
  // exits when the parent closes stdin. Arguments are forwarded without shell expansion.
  const csharp = `using System;
using System.Diagnostics;
using System.Text;
using System.IO;
using System.Threading.Tasks;
class Launcher {
  static string Quote(string value) {
    var result = new StringBuilder("\\\"");
    int slashes = 0;
    foreach (char c in value) {
      if (c == '\\\\') { slashes++; continue; }
      if (c == '\\"') { result.Append('\\\\', slashes * 2 + 1); result.Append(c); }
      else { result.Append('\\\\', slashes); result.Append(c); }
      slashes = 0;
    }
    result.Append('\\\\', slashes * 2); result.Append('"'); return result.ToString();
  }
  static async Task Pump(Stream input, Stream output, bool closeOutput) {
    try {
      var buffer = new byte[8192];
      int count;
      while ((count = await input.ReadAsync(buffer, 0, buffer.Length)) != 0) {
        await output.WriteAsync(buffer, 0, count); await output.FlushAsync();
      }
    }
    catch (IOException) { }
    finally { if (closeOutput) output.Close(); }
  }
  static int Main(string[] args) {
    Console.InputEncoding = new UTF8Encoding(false);
    Console.OutputEncoding = new UTF8Encoding(false);
    var command = new StringBuilder(Quote(${JSON.stringify(script)}));
    foreach (var arg in args) { command.Append(' '); command.Append(Quote(arg)); }
    var info = new ProcessStartInfo(${JSON.stringify(process.execPath)}, command.ToString());
    info.UseShellExecute = false;
    info.CreateNoWindow = true;
    info.RedirectStandardInput = true;
    info.RedirectStandardOutput = true;
    info.RedirectStandardError = true;
    using (var child = Process.Start(info)) {
      var input = Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream, true);
      var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput(), false);
      var error = Pump(child.StandardError.BaseStream, Console.OpenStandardError(), false);
      child.WaitForExit();
      Task.WaitAll(output, error);
      return child.ExitCode;
    }
  }
}`
  // Ensure a caller always supplies the original test fixture, not a binary.
  if (!readFileSync(script, 'utf8').includes('node')) throw new Error('Expected Node test fixture')
  writeFileSync(source, csharp, 'utf8')
  execFileSync(compiler, ['/nologo', '/target:exe', '/out:' + exe, source], { windowsHide: true })
  return exe
}
