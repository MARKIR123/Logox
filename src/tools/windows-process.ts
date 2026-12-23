import {spawn, type ChildProcess} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

// Pin the root before asking Node to confirm its original process handle is still live.
// Pin the whole tree before stopping any of it: Node ties its children to a job object, so Windows
// ends a shell together with its Node parent, and the shell's own children would no longer be found.
// A pinned handle keeps the PID from being reused. Look again after every kill for processes born meanwhile.
const stopTree = `
$ErrorActionPreference = 'Stop'
$tree = New-Object Collections.ArrayList
$ids = @{}
function Add-Process($p) {
  $null = $p.Handle
  $null = $tree.Add(@{ Process = $p; Id = $p.Id; Born = $p.StartTime })
  $ids[$p.Id] = $true
}
function Stop-Tree {
  $stopped = 0
  while ($true) {
    $children = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | Group-Object ParentProcessId -AsHashTable
    for ($i = 0; $i -lt $tree.Count; $i++) {
      foreach ($row in $children[[uint32]$tree[$i].Id]) {
        if ($ids[[int]$row.ProcessId]) { continue }
        try { $c = [Diagnostics.Process]::GetProcessById($row.ProcessId); $null = $c.Handle }
        catch [ArgumentException] { continue }
        if ($c.StartTime -ge $tree[$i].Born -and [Math]::Abs(($c.StartTime - $row.CreationDate).Ticks) -lt 10) { Add-Process $c }
      }
    }
    if ($stopped -eq $tree.Count) { return }
    for (; $stopped -lt $tree.Count; $stopped++) {
      $p = $tree[$stopped].Process
      try { $p.Kill() } catch { if (-not $p.WaitForExit(2000)) { throw } }
      if (-not $p.WaitForExit(2000)) { throw 'Process did not exit' }
    }
  }
}
$root = [Diagnostics.Process]::GetProcessById([int]$env:LOGOX_JOB_ROOT)
Add-Process $root
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'stop') { exit 1 }
Stop-Tree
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
