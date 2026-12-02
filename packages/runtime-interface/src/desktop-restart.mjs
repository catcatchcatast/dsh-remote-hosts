// CHG-20261125-DesktopRestart · Windows official Desktop host lifecycle.
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { createInterface } from 'node:readline'

export function isWindowsDesktopHost(proc) {
  return proc?.platform === 'win32' && typeof proc.send === 'function'
    && win32.basename(proc.execPath).toLowerCase() === 'deepseek harness.exe'
    && /[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]lib[\\/]index\.js$/i.test(proc.argv[1] ?? '')
}

// Restart Manager addresses one process by its PID and creation time. The
// helper inherits the interactive session from the backend, including over SSH.
const restartScript = String.raw`
$ErrorActionPreference = 'Stop'
$log = Join-Path $env:USERPROFILE '.dsh-mobile\desktop-restart-result.json'
function Record($stage) {
  @{ stage=$stage; oldDesktop=$desktop.Id; oldHost=$backend.Id; at=[DateTime]::UtcNow.ToString('o') } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $log -Encoding UTF8
}
try {
  $backend = Get-Process -Id $env:DSH_RESTART_HOST_PID
  $desktop = Get-Process -Id $env:DSH_RESTART_SHELL_PID
  $relation = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $backend.Id)
  if ($relation.ParentProcessId -ne $desktop.Id -or $desktop.Path -ne $backend.Path -or
      $desktop.ProcessName -ne 'DeepSeek Harness' -or $desktop.SessionId -ne (Get-Process -Id $PID).SessionId) { throw 'identity' }
  $rmDll = Join-Path $env:USERPROFILE '.dsh-mobile\desktop-rm-v1.dll'
  $rmSrc = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class DesktopRM {
  [StructLayout(LayoutKind.Sequential)] public struct ProcessKey { public int pid; public System.Runtime.InteropServices.ComTypes.FILETIME start; }
  [DllImport("rstrtmgr.dll",CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint handle, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll")] public static extern int RmRegisterResources(uint handle, uint files, IntPtr paths, uint count, ref ProcessKey process, uint services, IntPtr names);
  [DllImport("rstrtmgr.dll")] public static extern int RmShutdown(uint handle, uint flags, IntPtr callback);
  [DllImport("rstrtmgr.dll")] public static extern int RmEndSession(uint handle);
  public static ProcessKey Key(int pid, long time) {
    return new ProcessKey { pid=pid, start=new System.Runtime.InteropServices.ComTypes.FILETIME { dwLowDateTime=unchecked((int)time), dwHighDateTime=(int)(time >> 32) } };
  }
}
'@
  if (Test-Path -LiteralPath $rmDll) {
    try { Add-Type -Path $rmDll } catch { Add-Type -TypeDefinition $rmSrc }
  } else {
    try {
      $tmpDll = $rmDll + '.' + $PID + '.tmp.dll'
      Add-Type -TypeDefinition $rmSrc -OutputAssembly $tmpDll -OutputType Library
      Move-Item -LiteralPath $tmpDll -Destination $rmDll -Force
      Add-Type -Path $rmDll
    } catch {
      Add-Type -TypeDefinition $rmSrc
    }
  }
  [uint32]$handle=0
  $key=[Text.StringBuilder]::new(33)
  $rc=[DesktopRM]::RmStartSession([ref]$handle,0,$key)
  if ($rc) { throw "start-$rc" }
  try {
    $processKey=[DesktopRM]::Key($desktop.Id,$desktop.StartTime.ToUniversalTime().ToFileTimeUtc())
    $rc=[DesktopRM]::RmRegisterResources($handle,0,[IntPtr]::Zero,1,[ref]$processKey,0,[IntPtr]::Zero)
    if ($rc) { throw "register-$rc" }
    # The Electron host owns a Windows job. Its children can disappear with
    # the old desktop, so arm a same-session waiter outside that job first.
    $eventName='Local\dsh-desktop-'+[Guid]::NewGuid().ToString('N')
    $armed=[Threading.EventWaitHandle]::new($false,'ManualReset',$eventName)
    $waitScript=@'
$ErrorActionPreference='Stop'
$oldShell=Get-Process -Id $desktopPid
$oldHost=Get-Process -Id $enginePid
if ($oldShell.SessionId -ne (Get-Process -Id $PID).SessionId -or $oldShell.Path -ne $oldHost.Path) { exit 1 }
$exe=$oldShell.Path
$null=$oldShell.Handle
$null=$oldHost.Handle
$event=[Threading.EventWaitHandle]::OpenExisting($eventName)
[void]$event.Set()
$event.Dispose()
$record=@{oldDesktop=$desktopPid; oldHost=$enginePid}
try {
  if (!$oldShell.WaitForExit(90000) -or !$oldHost.WaitForExit(30000)) { throw 'exit-timeout' }
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Start-Process -FilePath $exe -WorkingDirectory (Split-Path -LiteralPath $exe) -WindowStyle Normal
  $record.stage='launched'
} catch { $record.stage="failed: "+$_.Exception.Message }
$record.at=[DateTime]::UtcNow.ToString('o')
$record | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $env:USERPROFILE '.dsh-mobile\desktop-restart-result.json') -Encoding UTF8
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
'@
    $taskName=$eventName.Substring(6)
    $prefix='$desktopPid='+$desktop.Id+'; $enginePid='+$backend.Id+"; "+'$eventName='+"'"+$eventName+"'; "+'$taskName='+"'"+$taskName+"'; "
    $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($prefix+$waitScript))
    $action=New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') -Argument ('--headless "'+(Join-Path $PSHOME 'powershell.exe')+'" -NoProfile -NonInteractive -EncodedCommand '+$encoded)
    $principal=New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings | Out-Null
    try {
      Start-ScheduledTask -TaskName $taskName
      if (!$armed.WaitOne(12000)) { throw 'relaunch-waiter-unavailable' }
      [Console]::WriteLine('ready'); [Console]::Out.Flush()
      if ([Console]::ReadLine() -ne 'restart') { throw 'cancelled' }
    } catch {
      Stop-ScheduledTask -TaskName $taskName
      Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
      if ($_.Exception.Message -eq 'cancelled') { return }
      throw
    } finally { $armed.Dispose() }
    Record 'requested'
    $rc=[DesktopRM]::RmShutdown($handle,0,[IntPtr]::Zero)
    if ($rc -and !$desktop.HasExited) { throw "shutdown-$rc" }
  } finally { [void][DesktopRM]::RmEndSession($handle) }
} catch { Record ("failed: " + $_.Exception.Message); exit 1 }
`

export function prepareDesktopRestart(proc, onFailure) {
  const env = { ...proc.env, DSH_RESTART_HOST_PID: String(proc.pid), DSH_RESTART_SHELL_PID: String(proc.ppid) }
  for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE', 'NODE_OPTIONS']) delete env[key]
  const child = spawn(win32.join(proc.env.SystemRoot ?? proc.env.SYSTEMROOT, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(restartScript, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env })
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout })
    const timer = setTimeout(() => { child.stdin.end(); reject(Object.assign(new Error('LOCAL_RESTART_READY_TIMEOUT'), { code: 'LOCAL_RESTART_READY_TIMEOUT' })) }, 45000)
    let committed = false
    const fail = () => {
      clearTimeout(timer)
      if (committed) onFailure()
      reject(Object.assign(new Error('LOCAL_RESTART_BROKER_FAILED'), { code: 'LOCAL_RESTART_BROKER_FAILED' }))
    }
    child.once('error', fail)
    child.stdin.on('error', fail)
    child.once('exit', code => { if (code !== 0 || !committed) fail() })
    lines.once('line', line => {
      clearTimeout(timer)
      if (line !== 'ready') { child.stdin.end(); fail(); return }
      resolve({
        commit() { committed = true; child.stdin.end('restart\n'); child.stdout.destroy(); child.unref() },
        cancel() { child.stdin.end() },
      })
    })
  })
}
