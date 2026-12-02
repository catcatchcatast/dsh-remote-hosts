// Public change history: docs/PUBLIC-CHANGES.md
'use strict'
// Public change history: docs/PUBLIC-CHANGES.md
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const LIMIT = 4096
const WINDOWS_PUBLISH_SCRIPT = `
$ErrorActionPreference='Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
$b64 = ([Console]::In.ReadToEnd()).Trim()
$raw = $utf8.GetString([Convert]::FromBase64String($b64))
$req = ConvertFrom-Json $raw
$dir = [string]$req.dir
$targetPid = [int]$req.pid
$stamp = (Get-Process -Id $targetPid -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$allowed = @($sid.Value, 'S-1-5-18')

function Test-SafeAcl($item) {
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'path' }
  $acl = $item.GetAccessControl()
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'owner' }
  foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin $allowed) { return $false }
  }
  return $true
}

function New-ProtectedAcl($isDir) {
  $sec = if ($isDir) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
  $inh = if ($isDir) { 'ContainerInherit,ObjectInherit' } else { 'None' }
  $sec.SetOwner($sid)
  $sec.SetAccessRuleProtection($true, $false)
  foreach ($id in $allowed) {
    $rule = New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.SecurityIdentifier]$id, 'FullControl', $inh, 'None', 'Allow')
    $sec.AddAccessRule($rule)
  }
  return $sec
}

if (Test-Path -LiteralPath $dir) {
  $di = Get-Item -LiteralPath $dir -Force
  if (-not $di.PSIsContainer) { throw 'path' }
  if (-not (Test-SafeAcl $di)) {
    $di.SetAccessControl((New-ProtectedAcl $true))
    if (-not (Test-SafeAcl $di)) { throw 'acl' }
  }
} else {
  [IO.Directory]::CreateDirectory($dir, (New-ProtectedAcl $true)) | Out-Null
}

$sha = [Security.Cryptography.SHA256]::Create()
try {
  foreach ($f in $req.files) {
    $content = ([string]$f.content).Replace('__DSH_PROCESS_STAMP__', $stamp)
    $bytes = $utf8.GetBytes($content)
    if ($f.maxBytes -and $bytes.Length -gt [int]$f.maxBytes) { throw 'size' }
    $target = [IO.Path]::Combine($dir, [string]$f.name)
    $wantSha = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    if ($f.skipIfSameSha -and (Test-Path -LiteralPath $target)) {
      $fi = Get-Item -LiteralPath $target -Force
      if (-not $fi.PSIsContainer -and (Test-SafeAcl $fi)) {
        $existing = [IO.File]::ReadAllBytes($target)
        $haveSha = [BitConverter]::ToString($sha.ComputeHash($existing)).Replace('-', '').ToLowerInvariant()
        if ($haveSha -eq $wantSha) { continue }
        if ($f.immutable) { throw 'adapter' }
      }
    }
    $tmp = [IO.Path]::Combine($dir, '.' + [Guid]::NewGuid().ToString() + '.tmp')
    $fsec = New-ProtectedAcl $false
    $owned = $false
    $complete = $false
    try {
      $stream = [IO.FileStream]::new($tmp, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $fsec)
      $owned = $true
      try {
        $stream.Write($bytes, 0, $bytes.Length)
        $stream.Flush($true)
      } finally {
        $stream.Dispose()
      }
      if (Test-Path -LiteralPath $target) {
        $ti = Get-Item -LiteralPath $target -Force
        if ($ti.PSIsContainer) { throw 'path' }
        if (-not (Test-SafeAcl $ti)) {
          $ti.SetAccessControl($fsec)
        }
        [IO.File]::Delete($target)
      }
      [IO.File]::Move($tmp, $target)
      $complete = $true
    } finally {
      if ($owned -and -not $complete -and (Test-Path -LiteralPath $tmp)) {
        [IO.File]::Delete($tmp)
      }
    }
  }
} finally {
  $sha.Dispose()
}
Write-Output $stamp
`

function portNumber(value) {
  if (!/^\d{1,5}$/.test(String(value)) || +value < 1 || +value > 65535) throw new Error('BOOTSTRAP_INVALID_PORT')
  return +value
}
function ps(script, env = {}, input) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 65536,
    env: { ...process.env, ...env }, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  }).trim()
}
function processStamp(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('BOOTSTRAP_INVALID_PROCESS')
  if (process.platform === 'win32') return ps('(Get-Process -Id ([int]$env:DSH_BOOT_PID) -ErrorAction Stop).StartTime.ToUniversalTime().Ticks.ToString()', { DSH_BOOT_PID: String(pid) })
  if (process.platform === 'linux') {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() + ':' + stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  }
  return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 3000 }).trim()
}
function assertOwner(target, directory = false) {
  const st = fs.lstatSync(target)
  if (st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile())) throw new Error('BOOTSTRAP_UNSAFE_PATH')
  if (process.platform !== 'win32') {
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) throw new Error('BOOTSTRAP_UNSAFE_PERMISSIONS')
    return
  }
  const result = ps(`$ErrorActionPreference='Stop'; $p=$env:DSH_BOOT_PATH; $i=Get-Item -LiteralPath $p -Force; if(($i.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'path'}; $a=$i.GetAccessControl(); $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User; if($a.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){throw 'owner'}; foreach($r in $a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){if($r.AccessControlType -eq 'Allow' -and $r.IdentityReference.Value -notin @($sid.Value,'S-1-5-18')){throw 'acl'}}; 'ok'`, { DSH_BOOT_PATH: target })
  if (result !== 'ok') throw new Error('BOOTSTRAP_UNSAFE_PERMISSIONS')
}
function ensureDirectoryPosix(home) {
  const dir = path.join(home, '.dsh-mobile')
  if (fs.existsSync(dir)) {
    assertOwner(dir, true)
    return dir
  }
  fs.mkdirSync(dir, { mode: 0o700 })
  assertOwner(dir, true)
  return dir
}
function atomicPrivateWritePosix(dir, name, data, immutable = false, skipIfSameSha = false) {
  const target = path.join(dir, name)
  const buf = Buffer.from(data, 'utf8')
  if (skipIfSameSha && fs.existsSync(target)) {
    try {
      assertOwner(target)
      const existing = fs.readFileSync(target)
      if (existing.equals(buf)) return
      if (immutable) throw new Error('BOOTSTRAP_INVALID_ADAPTER')
    } catch (error) {
      if (error?.message === 'BOOTSTRAP_INVALID_ADAPTER') throw error
    }
  }
  const temp = path.join(dir, '.' + randomUUID() + '.tmp')
  let fd, owned = false
  try {
    fd = fs.openSync(temp, 'wx', 0o600)
    owned = true
    assertOwner(temp)
    fs.writeFileSync(fd, buf)
    fs.fsyncSync(fd)
    fs.closeSync(fd); fd = undefined
    if (immutable) {
      try { fs.linkSync(temp, target) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
      if (!readPrivateAdapter(target).equals(buf)) throw new Error('BOOTSTRAP_INVALID_ADAPTER')
      return
    }
    if (fs.existsSync(target)) assertOwner(target)
    fs.renameSync(temp, target)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
    if (owned && fs.existsSync(temp)) fs.unlinkSync(temp)
  }
}
function readPrivateAdapter(target) {
  assertOwner(target)
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > 65536) throw new Error('BOOTSTRAP_INVALID_ADAPTER')
    const buffer = Buffer.alloc(65537)
    let size = 0, read
    while (size < buffer.length && (read = fs.readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += read
    if (size > 65536) throw new Error('BOOTSTRAP_INVALID_ADAPTER')
    return buffer.subarray(0, size)
  } finally { fs.closeSync(fd) }
}
function validateIdentity(record, port, knownStamp) {
  if (record.version !== 1 || record.port !== port || typeof record.instanceId !== 'string' || !/^[0-9a-f-]{36}$/.test(record.instanceId)) throw new Error('BOOTSTRAP_INVALID_RECORD')
  let stamp = knownStamp
  if (stamp === undefined) {
    try { stamp = processStamp(record.pid) } catch { throw new Error('BOOTSTRAP_STALE_INSTANCE') }
  }
  if (!record.processStamp || stamp !== record.processStamp) throw new Error('BOOTSTRAP_STALE_INSTANCE')
  return record
}
function validateUrl(record, port) {
  const u = new URL(record.authenticatedRootUrl)
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || +u.port !== port || u.pathname !== '/' || u.username || u.password || u.hash || [...u.searchParams.keys()].join(',') !== 'token' || !u.searchParams.get('token')) throw new Error('BOOTSTRAP_INVALID_URL')
  return record
}
function validate(record, port, knownStamp) {
  validateIdentity(record, port, knownStamp)
  return validateUrl(record, port)
}
function readRecord(port, home = os.homedir(), legacy = true, dirChecked = false) {
  const selector = port === 'desktop' ? 'desktop' : portNumber(port)
  const dir = path.join(home, '.dsh-mobile')
  // Read-only path: verify owner/ACL without rewriting ACLs on every read.
  if (!dirChecked) assertOwner(dir, true)
  const file = path.join(dir, `bootstrap-${selector}.json`)
  assertOwner(file)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > LIMIT) throw new Error('BOOTSTRAP_INVALID_SIZE')
    const record = JSON.parse(fs.readFileSync(fd, 'utf8'))
    ;(legacy ? validate : validateIdentity)(record, selector === 'desktop' ? portNumber(record.port) : selector)
    if (selector === 'desktop') {
      const numeric = readRecord(record.port, home, legacy, true)
      if (numeric.instanceId !== record.instanceId || numeric.pid !== record.pid || numeric.processStamp !== record.processStamp || numeric.authenticatedRootUrl !== record.authenticatedRootUrl) throw new Error('BOOTSTRAP_STALE_INSTANCE')
    }
    return record
  } finally { fs.closeSync(fd) }
}
function readBootstrap(port, home = os.homedir()) {
  const record = readRecord(port, home)
  return { version: 1, port: record.port, pid: record.pid, instanceId: record.instanceId, authenticatedRootUrl: record.authenticatedRootUrl }
}
async function readBootstrapV2(request, { signal, home = os.homedir() } = {}) {
  const retryable = new Set(['UNAVAILABLE', 'STALE_INSTANCE', 'TIMEOUT'])
  const codes = new Set(['INVALID_REQUEST', 'UNAVAILABLE', 'UNSAFE_MATERIAL', 'STALE_INSTANCE', 'AUTHENTICATION_FAILED', 'TIMEOUT', 'CANCELLED', 'OUTPUT_TOO_LARGE'])
  const failure = code => ({ version: 2, ok: false, error: { code, retryable: retryable.has(code) } })
  try {
    if (signal?.aborted) return failure('CANCELLED')
    if (!request || typeof request !== 'object' || Array.isArray(request) || Object.keys(request).sort().join(',') !== 'forwardPort,generation,port,version' ||
        request.version !== 2 || !Number.isSafeInteger(request.port) || request.port < 1 || request.port > 65535 ||
        !Number.isSafeInteger(request.forwardPort) || request.forwardPort < 1024 || request.forwardPort > 65535 ||
        typeof request.generation !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(request.generation)) return failure('INVALID_REQUEST')
    const material = readRecord(request.port, home, false)
    if (material.authAdapterSha256 === undefined) return failure('UNAVAILABLE')
    if (typeof material.authAdapterSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(material.authAdapterSha256)) return failure('UNSAFE_MATERIAL')
    const adapterPath = path.join(home, '.dsh-mobile', `read-bootstrap-auth-${material.authAdapterSha256}.cjs`)
    const source = readPrivateAdapter(adapterPath)
    if (createHash('sha256').update(source).digest('hex') !== material.authAdapterSha256) return failure('UNSAFE_MATERIAL')
    const adapter = require(adapterPath)
    const binding = adapter.validateRequest(request)
    const headers = await adapter.exchangeCredential(material, binding, { signal })
    if (signal?.aborted) return failure('CANCELLED')
    const after = readRecord(binding.port, home, false)
    if (after.pid !== material.pid || after.instanceId !== material.instanceId || after.processStamp !== material.processStamp ||
        after.authenticatedRootUrl !== material.authenticatedRootUrl || after.authAdapterSha256 !== material.authAdapterSha256) return failure('STALE_INSTANCE')
    return adapter.success(material, binding, headers)
  } catch (error) {
    const code = codes.has(error?.code) ? error.code : error?.code === 'ENOENT' ? 'UNAVAILABLE' :
      /BOOTSTRAP_STALE_INSTANCE/.test(error?.message ?? '') ? 'STALE_INSTANCE' : 'UNSAFE_MATERIAL'
    return failure(code)
  }
}
function cleanupPublishedFiles({ dir, names, instanceId } = {}) {
  if (!dir || !Array.isArray(names) || !instanceId) return
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const st = fs.lstatSync(file)
      if (st.isSymbolicLink() || !st.isFile()) continue
      if (JSON.parse(fs.readFileSync(file, 'utf8')).instanceId === instanceId) fs.unlinkSync(file)
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('BOOTSTRAP_CLEANUP_FAILED')
    }
  }
}
function publishBootstrap(port, authenticatedRootUrl, home = os.homedir(), authAdapterSource, profile) {
  port = portNumber(port)
  const instanceId = randomUUID()
  const record = { version: 1, port, pid: process.pid, instanceId, processStamp: '__DSH_PROCESS_STAMP__', issuedAt: new Date().toISOString(), authenticatedRootUrl }
  if (authAdapterSource !== undefined) {
    if (typeof authAdapterSource !== 'string' || Buffer.byteLength(authAdapterSource) > 65536) throw new Error('BOOTSTRAP_INVALID_ADAPTER')
    record.authAdapterSha256 = createHash('sha256').update(authAdapterSource).digest('hex')
  } else {
    validateUrl(record, port)
  }
  const names = [`bootstrap-${port}.json`, ...(profile === 'desktop' ? ['bootstrap-desktop.json'] : [])]
  const selfSource = fs.readFileSync(__filename, 'utf8')
  let dir
  if (process.platform === 'win32') {
    dir = path.join(home, '.dsh-mobile')
    const template = JSON.stringify(record)
    const files = []
    if (authAdapterSource !== undefined) {
      files.push({ name: `read-bootstrap-auth-${record.authAdapterSha256}.cjs`, content: authAdapterSource, immutable: true, skipIfSameSha: true })
    }
    files.push({ name: 'read-bootstrap.cjs', content: selfSource, immutable: false, skipIfSameSha: true })
    for (const name of names) {
      files.push({ name, content: template, immutable: false, skipIfSameSha: false, maxBytes: LIMIT })
    }
    const payload = Buffer.from(JSON.stringify({ dir, pid: process.pid, files }), 'utf8').toString('base64')
    const stamp = ps(WINDOWS_PUBLISH_SCRIPT, {}, payload)
    if (!stamp) throw new Error('BOOTSTRAP_PUBLISH_FAILED')
  } else {
    record.processStamp = processStamp(process.pid)
    ;(authAdapterSource === undefined ? validate : validateIdentity)(record, port, record.processStamp)
    const data = JSON.stringify(record)
    if (Buffer.byteLength(data) > LIMIT) throw new Error('BOOTSTRAP_INVALID_SIZE')
    dir = ensureDirectoryPosix(home)
    if (authAdapterSource !== undefined) atomicPrivateWritePosix(dir, `read-bootstrap-auth-${record.authAdapterSha256}.cjs`, authAdapterSource, true, true)
    atomicPrivateWritePosix(dir, 'read-bootstrap.cjs', selfSource, false, true)
    for (const name of names) atomicPrivateWritePosix(dir, name, data)
  }
  const cleanupMeta = { dir, names, instanceId }
  const disposer = () => cleanupPublishedFiles(cleanupMeta)
  disposer.cleanupMeta = cleanupMeta
  return disposer
}
module.exports = { publishBootstrap, readBootstrap, readBootstrapV2, portNumber, cleanupPublishedFiles }
if (require.main === module) {
  try { process.stdout.write(JSON.stringify(readBootstrap(process.argv[2]))) }
  catch { process.stderr.write('DSH_BOOTSTRAP_UNAVAILABLE\n'); process.exitCode = 1 }
}
