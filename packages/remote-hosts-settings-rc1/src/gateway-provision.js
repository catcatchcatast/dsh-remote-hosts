// Public change history: docs/PUBLIC-CHANGES.md
import { execFile } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

const CERT_RENEW_THRESHOLD_MS = 14 * 24 * 60 * 60 * 1000
const MANAGED_FIREWALL_PREFIX = 'DSH-Standard-Gateway-'

export function isLoopbackHost(host) {
  const value = String(host ?? '').trim().toLowerCase()
  return value === '127.0.0.1' || value === '::1' || value === 'localhost'
}

export function isTailscaleIpv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip ?? '').trim())
  if (!m) return false
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4])
  return a === 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255
}

export function defaultTailscaleBin(platform = process.platform) {
  if (platform === 'win32') {
    for (const candidate of [
      'C:\\Program Files\\Tailscale\\tailscale.exe',
      'C:\\Program Files (x86)\\Tailscale\\tailscale.exe',
    ]) {
      if (existsSync(candidate)) return candidate
    }
  }
  return 'tailscale'
}

export function defaultGatewayTlsDir() {
  return join(homedir(), '.dsh-mobile', 'gateway-tls')
}

export function localInterfaceAddresses(ifaces = networkInterfaces()) {
  const set = new Set()
  for (const entries of Object.values(ifaces ?? {})) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (entry && typeof entry.address === 'string' && entry.address) {
        set.add(entry.address)
      }
    }
  }
  return set
}

function execFileAsync(bin, args, { timeoutMs = 15_000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: timeoutMs, maxBuffer }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

export async function detectTailscaleStatus(deps = {}) {
  const runExec = deps.execFileAsync ?? execFileAsync
  const bin = deps.tailscaleBin ?? defaultTailscaleBin(deps.platform)
  try {
    const { stdout } = await runExec(bin, ['status', '--json'], { timeoutMs: 5_000 })
    const raw = JSON.parse(stdout || '{}')
    const selfNode = raw?.Self ?? {}
    const ips = Array.isArray(selfNode.TailscaleIPs) ? selfNode.TailscaleIPs : []
    const tailscaleIp = ips.find(ip => isTailscaleIpv4(ip)) || ''
    const rawDns = typeof selfNode.DNSName === 'string' ? selfNode.DNSName.trim().replace(/\.$/, '') : ''
    const certDomains = Array.isArray(raw?.CertDomains)
      ? raw.CertDomains.map(d => String(d ?? '').trim().replace(/\.$/, '')).filter(Boolean)
      : []
    const dnsName = certDomains[0] || rawDns
    const running = raw?.BackendState === 'Running' && Boolean(tailscaleIp)
    return {
      running,
      backendState: String(raw?.BackendState ?? ''),
      tailscaleIp,
      dnsName,
      certDomains,
      hostName: String(selfNode.HostName ?? ''),
    }
  } catch {
    return {
      running: false,
      backendState: '',
      tailscaleIp: '',
      dnsName: '',
      certDomains: [],
      hostName: '',
    }
  }
}

export function isValidCertForDns(certPem, dnsName, nowMs = Date.now(), minRemainingMs = CERT_RENEW_THRESHOLD_MS) {
  if (!certPem || !dnsName) return { valid: false, reason: 'missing' }
  try {
    const cert = new X509Certificate(certPem)
    const validToMs = Date.parse(cert.validTo)
    if (!Number.isFinite(validToMs) || validToMs - nowMs < minRemainingMs) {
      return { valid: false, reason: 'expiring', validTo: cert.validTo }
    }
    const target = dnsName.toLowerCase()
    const san = String(cert.subjectAltName ?? '').toLowerCase()
    const subject = String(cert.subject ?? '').toLowerCase()
    const matchesDns = san.includes(`dns:${target}`) || subject.includes(`cn=${target}`)
    if (!matchesDns) return { valid: false, reason: 'dns-mismatch', validTo: cert.validTo }
    return { valid: true, validTo: cert.validTo }
  } catch {
    return { valid: false, reason: 'parse-error' }
  }
}

export async function ensureTailscaleTlsCert({ dnsName, tlsDir = defaultGatewayTlsDir(), forceRenew = false }, deps = {}) {
  const cleanDns = String(dnsName ?? '').trim().replace(/\.$/, '').toLowerCase()
  if (!cleanDns || !/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(cleanDns)) {
    throw new Error('GATEWAY_TLS_CERT_FAILED')
  }
  const runExec = deps.execFileAsync ?? execFileAsync
  const bin = deps.tailscaleBin ?? defaultTailscaleBin(deps.platform)
  const nowMs = deps.nowMs ?? Date.now()
  await mkdir(tlsDir, { recursive: true })

  const certFile = join(tlsDir, `${cleanDns}.crt`)
  const keyFile = join(tlsDir, `${cleanDns}.key`)
  let renewed = false
  let validTo = ''

  if (!forceRenew && existsSync(certFile) && existsSync(keyFile)) {
    try {
      const certPem = readFileSync(certFile, 'utf8')
      const keyPem = readFileSync(keyFile, 'utf8')
      if (certPem.length > 0 && keyPem.length > 0) {
        const check = isValidCertForDns(certPem, cleanDns, nowMs)
        if (check.valid) validTo = check.validTo
      }
    } catch { /* fall through to renew */ }
  }

  if (!validTo) {
    const tmpSuffix = `${process.pid}.${Date.now()}.tmp`
    const tmpCert = `${certFile}.${tmpSuffix}`
    const tmpKey = `${keyFile}.${tmpSuffix}`
    try {
      await runExec(bin, ['cert', '--cert-file', tmpCert, '--key-file', tmpKey, cleanDns], { timeoutMs: 30_000 })
      const certPem = readFileSync(tmpCert, 'utf8')
      const keyPem = readFileSync(tmpKey, 'utf8')
      const check = isValidCertForDns(certPem, cleanDns, nowMs, 0)
      if (!check.valid || !keyPem.trim()) throw new Error('GATEWAY_TLS_CERT_FAILED')
      await rename(tmpCert, certFile)
      await rename(tmpKey, keyFile)
      validTo = check.validTo
      renewed = true
    } catch (error) {
      await unlink(tmpCert).catch(() => {})
      await unlink(tmpKey).catch(() => {})
      const combined = `${error?.message ?? ''}\n${error?.stderr ?? ''}\n${error?.stdout ?? ''}`
      if (/access denied|permission denied|not allowed|--operator/i.test(combined)) {
        throw new Error('GATEWAY_TLS_CERT_PERMISSION_DENIED')
      }
      if (/https.*not enabled|not enabled.*https|cert.*not enabled/i.test(combined)) {
        throw new Error('GATEWAY_TAILSCALE_HTTPS_DISABLED')
      }
      throw new Error('GATEWAY_TLS_CERT_FAILED')
    }
  }

  // Clean up stale cert/key files belonging to previous hostnames in gateway-tls/
  const cleanedFiles = []
  try {
    const entries = await readdir(tlsDir)
    const keep = new Set([`${cleanDns}.crt`, `${cleanDns}.key`])
    for (const entry of entries) {
      if (!/\.(crt|key|pem)$/i.test(entry) || keep.has(entry)) continue
      try {
        await unlink(join(tlsDir, entry))
        cleanedFiles.push(entry)
      } catch { /* best-effort cleanup */ }
    }
  } catch { /* ignore */ }

  return { certFile, keyFile, dnsName: cleanDns, renewed, cleanedFiles, validTo }
}

function escapePsSingle(value) {
  return String(value ?? '').replace(/'/g, "''")
}

async function inspectWindowsFirewall(execPath, port, runExec) {
  const escapedExec = escapePsSingle(String(execPath || '').toLowerCase())
  // Read-only HKLM FirewallPolicy registry inspection (~200ms vs ~10s CIM/WMI Get-NetFirewallRule scan)
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$base = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy'
$profiles = @('DomainProfile','StandardProfile','PublicProfile') | ForEach-Object {
  $p = Get-ItemProperty "$base\\$_" -ErrorAction SilentlyContinue
  @{ Name=$_; Enabled=($p.EnableFirewall -eq 1); DefaultInboundAction=$(if ($p.DefaultInboundAction -eq 0) { 'Allow' } else { 'Block' }) }
}
$rulesKey = Get-ItemProperty "$base\\FirewallRules" -ErrorAction SilentlyContinue
$managed = @()
$blockers = @()
$execLower = '${escapedExec}'
if ($rulesKey) {
  foreach ($prop in $rulesKey.PSObject.Properties) {
    $name = $prop.Name
    if ($name -like 'PS*') { continue }
    $val = [string]$prop.Value
    if ($name -like '${MANAGED_FIREWALL_PREFIX}*') {
      $active = $val -match '\\|Active=TRUE\\|'
      $action = if ($val -match '\\|Action=Allow\\|') { 'Allow' } else { 'Block' }
      $lport = if ($val -match '\\|LPort=([^|]+)\\|') { $Matches[1] } else { '' }
      $managed += @{ Name=$name; Enabled=$active; Action=$action; LocalPort=$lport }
    } elseif ($execLower -and $val -match '\\|Action=Block\\|' -and $val -match '\\|Dir=In\\|' -and $val -match '\\|Active=TRUE\\|') {
      if ($val.ToLowerInvariant().Contains("app=$execLower")) {
        $blockers += @{ Name=$name; DisplayName=$name }
      }
    }
  }
}
@{ Interactive=[Environment]::UserInteractive; Profiles=$profiles; Managed=$managed; Blockers=$blockers } | ConvertTo-Json -Depth 4 -Compress
`.trim()
  const { stdout } = await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { timeoutMs: 8_000 })
  const parsed = JSON.parse(stdout.trim() || '{}')
  return {
    interactive: parsed.Interactive !== false,
    profiles: Array.isArray(parsed.Profiles) ? parsed.Profiles : [],
    managed: Array.isArray(parsed.Managed) ? parsed.Managed : [],
    blockers: Array.isArray(parsed.Blockers) ? parsed.Blockers : [],
  }
}

export function computeWindowsFirewallPlan(inspection, { enabled, host, port, execPath }) {
  const needsAllow = enabled === true && !isLoopbackHost(host) && Number.isInteger(port) && port >= 1024
  const targetRuleName = needsAllow ? `${MANAGED_FIREWALL_PREFIX}${port}-Tailscale` : ''
  const activeBlockingProfile = inspection.profiles.some(p => p.Enabled === true && p.DefaultInboundAction !== 'Allow')
  const staleManagedNames = inspection.managed
    .filter(r => !needsAllow || r.Name !== targetRuleName || String(r.LocalPort) !== String(port))
    .map(r => r.Name)
  const matchingRule = needsAllow
    ? inspection.managed.find(r => r.Name === targetRuleName && r.Enabled === true && r.Action === 'Allow' && String(r.LocalPort) === String(port))
    : null
  const needCreateRule = needsAllow && activeBlockingProfile && !matchingRule
  const blockerNames = needsAllow ? inspection.blockers.map(b => b.Name).filter(Boolean) : []
  const needsElevation = staleManagedNames.length > 0 || needCreateRule || blockerNames.length > 0
  return {
    needsAllow,
    targetRuleName,
    activeBlockingProfile,
    staleManagedNames,
    needCreateRule,
    blockerNames,
    needsElevation,
    execPath: execPath || '',
  }
}

async function applyWindowsFirewallElevated(plan, { port, execPath }, runExec) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
  ]
  for (const name of plan.staleManagedNames) {
    lines.push(`Remove-NetFirewallRule -Name '${escapePsSingle(name)}' -ErrorAction SilentlyContinue`)
  }
  for (const name of plan.blockerNames) {
    lines.push(`Disable-NetFirewallRule -Name '${escapePsSingle(name)}' -ErrorAction SilentlyContinue`)
  }
  if (plan.needCreateRule) {
    const ruleName = escapePsSingle(plan.targetRuleName)
    const displayName = escapePsSingle(`DSH Standard Gateway ${port} (Tailscale)`)
    const progClause = execPath ? ` -Program '${escapePsSingle(execPath)}'` : ''
    lines.push(`Remove-NetFirewallRule -Name '${ruleName}' -ErrorAction SilentlyContinue`)
    lines.push(`New-NetFirewallRule -Name '${ruleName}' -DisplayName '${displayName}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -RemoteAddress @('100.64.0.0/10','fd7a:115c:a1e0::/48')${progClause} -Profile Any -Enabled True | Out-Null`)
  }
  const scriptFile = join(tmpdir(), `dsh-gw-fw-${process.pid}-${Date.now()}.ps1`)
  await writeFile(scriptFile, lines.join('\r\n') + '\r\n', 'utf8')
  try {
    const launcher = `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','${escapePsSingle(scriptFile)}'); exit $p.ExitCode`
    await runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', launcher], { timeoutMs: 45_000 })
  } finally {
    await unlink(scriptFile).catch(() => {})
  }
}

export async function reconcileGatewayFirewall({ enabled, host, port, execPath = process.execPath }, deps = {}) {
  const platform = deps.platform ?? process.platform
  const runExec = deps.execFileAsync ?? execFileAsync
  const env = deps.env ?? process.env

  if (platform === 'win32') {
    let before
    try {
      before = await (deps.inspectWindowsFirewall ?? inspectWindowsFirewall)(execPath, port, runExec)
    } catch {
      return { status: 'unknown', changed: false, cleanedRules: [] }
    }
    const plan = computeWindowsFirewallPlan(before, { enabled, host, port, execPath })
    if (!plan.needsElevation) {
      return { status: 'ok', changed: false, cleanedRules: [] }
    }
    const headless = Boolean(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY) || before.interactive === false
    if (headless && !deps.allowInteractiveInTests) {
      return { status: 'needs-permission', changed: false, cleanedRules: [] }
    }
    try {
      await (deps.applyWindowsFirewallElevated ?? applyWindowsFirewallElevated)(plan, { port, execPath }, runExec)
      const after = await (deps.inspectWindowsFirewall ?? inspectWindowsFirewall)(execPath, port, runExec)
      const remaining = computeWindowsFirewallPlan(after, { enabled, host, port, execPath })
      if (!remaining.needsElevation) {
        return {
          status: 'ok',
          changed: true,
          cleanedRules: [...plan.staleManagedNames, ...plan.blockerNames],
        }
      }
      return { status: 'needs-permission', changed: false, cleanedRules: [] }
    } catch {
      return { status: 'needs-permission', changed: false, cleanedRules: [] }
    }
  }

  if (platform === 'linux') {
    if (!enabled || isLoopbackHost(host)) return { status: 'ok', changed: false, cleanedRules: [] }
    try {
      const { stdout } = await runExec('ufw', ['status'], { timeoutMs: 4_000 })
      if (/status:\s*inactive/i.test(stdout)) return { status: 'ok', changed: false, cleanedRules: [] }
      if (new RegExp(`\\b${port}(?:/tcp)?\\b.*ALLOW`, 'i').test(stdout)) return { status: 'ok', changed: false, cleanedRules: [] }
      return { status: 'needs-permission', changed: false, cleanedRules: [] }
    } catch {
      return { status: 'ok', changed: false, cleanedRules: [] }
    }
  }

  return { status: 'ok', changed: false, cleanedRules: [] }
}

export function selfTestGatewayHttps({ protocol = 'https', connectIp, dnsName, port, timeoutMs = 5_000 }) {
  const isHttps = protocol === 'https'
  const targetHost = connectIp || dnsName || '127.0.0.1'
  const hostHeader = `${dnsName || targetHost}:${port}`
  return new Promise(resolve => {
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const req = (isHttps ? https : http).request({
      host: targetHost,
      port,
      ...(isHttps && dnsName ? { servername: dnsName } : {}),
      method: 'GET',
      path: '/_gateway/info',
      headers: { host: hostHeader },
    }, res => {
      res.resume()
      const status = res.statusCode ?? 0
      const ok = status === 200 || status === 401 || status === 403
      finish({ ok, status, errorCode: ok ? '' : `HTTP_${status}` })
    })
    const timer = setTimeout(() => {
      req.destroy()
      finish({ ok: false, status: 0, errorCode: 'TIMEOUT' })
    }, timeoutMs)
    req.on('error', err => {
      finish({ ok: false, status: 0, errorCode: String(err?.code || err?.message || 'ERROR') })
    })
    req.end()
  })
}

export function resolveSmartBindHost(requestedHost, tailscaleIp, localIps = localInterfaceAddresses()) {
  const raw = String(requestedHost ?? '').trim()
  if (!raw || raw.toLowerCase() === 'auto') {
    return tailscaleIp || '127.0.0.1'
  }
  // If user previously saved an old Tailscale IP that is no longer bound to any NIC, auto-heal to current Tailscale IP
  if (isTailscaleIpv4(raw) && tailscaleIp && raw !== tailscaleIp && !localIps.has(raw)) {
    return tailscaleIp
  }
  // Keep valid explicit host (127.0.0.1, 0.0.0.0, current Tailscale IP, etc.)
  if (raw === '0.0.0.0' || raw === '::' || isLoopbackHost(raw) || isIP(raw) !== 0) {
    return raw
  }
  return raw
}
