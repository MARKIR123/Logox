import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

// Pin the root before asking Node to confirm its original process handle is still live.
// Unlike taskkill /T (one snapshot before termination), .NET stops each parent before
// enumerating children. On Windows PowerShell 5 use the same ordering, retaining the
// parent's handle through enumeration and checking birth times against PID reuse.
const stopTree = `
$ErrorActionPreference = 'Stop'
function Stop-Branch($p) {
  $null = $p.Handle
  if ($PSVersionTable.PSVersion.Major -ge 7) { $p.Kill($true); return }
  $born = $p.StartTime
  $p.Kill()
  $p.WaitForExit()
  foreach ($row in Get-CimInstance Win32_Process -Filter "ParentProcessId=$($p.Id)" -Property ProcessId,CreationDate) {
    try { $c = [Diagnostics.Process]::GetProcessById($row.ProcessId); $null = $c.Handle }
    catch [ArgumentException] { continue }
    try {
      if ($c.StartTime -ge $born -and [Math]::Abs(($c.StartTime - $row.CreationDate).Ticks) -lt 10) { Stop-Branch $c }
    } finally { $c.Dispose() }
  }
}
$root = [Diagnostics.Process]::GetProcessById([int]$env:LOGOX_JOB_ROOT)
$null = $root.Handle
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'stop') { exit 1 }
Stop-Branch $root
`;

/** Only invoked on explicit stop; no startup cost or permanent watchdog. */
export async function stopWindowsTree(child: ChildProcess): Promise<boolean> {
  const pwsh = process.env.ProgramFiles && join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
  const exe = pwsh && existsSync(pwsh) ? pwsh : join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise(resolve => {
    const helper = spawn(exe, ['-NoProfile', '-NonInteractive', '-Command', stopTree], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 9_000,
      env: {...process.env, LOGOX_JOB_ROOT: String(child.pid)},
    });
    helper.stdin.on('error', () => {}); // helper exited before the acknowledgement
    helper.stdout.once('data', (data: Buffer) => {
      // Never acknowledge incidental startup output before the helper holds the handle.
      helper.stdin.end(data.toString().trim() === 'ready' && child.kill(0) ? 'stop\n' : '');
    });
    helper.once('error', () => resolve(false));
    helper.once('close', code => resolve(code === 0));
  });
}
