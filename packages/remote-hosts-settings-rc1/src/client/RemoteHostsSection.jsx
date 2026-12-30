// Public change history: docs/PUBLIC-CHANGES.md
import { useCallback, useEffect, useRef, useState } from 'react'
import { qrSvgPath } from './qr-svg.js'

const card = {
  border: '1px solid var(--dsw-alias-border-l2)',
  borderRadius: 12,
  padding: '12px 14px',
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
}
const row = { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }
const button = {
  font: 'inherit',
  padding: '4px 10px',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-secondary, transparent)',
  color: 'var(--dsw-alias-label-primary)',
  cursor: 'pointer',
}
const input = {
  font: 'inherit',
  padding: '4px 8px',
  borderRadius: 8,
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'transparent',
  color: 'inherit',
  colorScheme: 'light dark',
}
const muted = { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' }

function browserDiagnosticsSnapshot() {
  if (typeof window === 'undefined') return 'notAvailable'
  const diagnostics = window.__DSH_REMOTE_DIAGNOSTICS__
  if (typeof diagnostics?.snapshot !== 'function') return 'notAvailable'
  try {
    return diagnostics.snapshot() ?? 'notAvailable'
  } catch {
    return 'notAvailable'
  }
}

function downloadJsonFile(filename, value) {
  const objectUrl = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = objectUrl
  link.download = filename
  try {
    document.body?.appendChild(link)
    link.click()
  } finally {
    link.remove()
    const revoke = () => URL.revokeObjectURL(objectUrl)
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') window.setTimeout(revoke, 0)
    else revoke()
  }
}

function errorText(t, code) {
  if (!code) return ''
  const key = `error_${code}`
  const text = t(key)
  return text === key ? t('error_HOST_UNAVAILABLE') : text
}

function previewPairingInput(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  try {
    let uri = text
    let json = null
    if (text.startsWith('{')) {
      json = JSON.parse(text)
      if (!json || typeof json !== 'object' || Array.isArray(json)) return null
      uri = typeof json.uri === 'string' ? json.uri.trim() : ''
    }
    let url = ''
    let code = ''
    let label = ''
    let id = ''
    let ip = ''
    if (uri) {
      const parsed = new URL(uri)
      if (parsed.protocol !== 'dsh-peer:') return null
      url = (parsed.searchParams.get('url') ?? '').trim()
      code = (parsed.searchParams.get('code') ?? '').trim()
      label = (parsed.searchParams.get('label') ?? '').trim()
      id = (parsed.searchParams.get('id') ?? '').trim()
      ip = (parsed.searchParams.get('ip') ?? parsed.searchParams.get('connectIp') ?? '').trim()
    }
    if (json) {
      if (!url) url = String(json.url ?? json.baseUrl ?? json.gatewayUrl ?? '').trim()
      if (!code) code = String(json.code ?? '').trim()
      if (!label) label = String(json.label ?? '').trim()
      if (!id) id = String(json.id ?? json.hostId ?? '').trim()
      if (!ip) ip = String(json.ip ?? json.connectIp ?? '').trim()
    }
    if (!url || !code) return null
    const gw = new URL(url)
    const valid = gw.protocol === 'https:' || (gw.protocol === 'http:' && gw.hostname === '127.0.0.1' && Boolean(gw.port))
    if (!valid) return null
    return {
      url: gw.origin,
      label: label || id || gw.hostname.split('.')[0],
      ip,
    }
  } catch {
    return null
  }
}

function PairingQrPanel({ pairInfo, remainingSec, pairBusy, copied, onRefresh, onCopy, onDownload, onClose, t }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 6, borderTop: '1px solid var(--dsw-alias-border-l1)' }}>
      <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
        <div style={{ background: '#fff', padding: 10, borderRadius: 10, lineHeight: 0, flexShrink: 0, opacity: remainingSec > 0 ? 1 : 0.35 }}>
          <svg
            width={180}
            height={180}
            viewBox={`0 0 ${pairInfo.svg.size} ${pairInfo.svg.size}`}
            shapeRendering="crispEdges"
            role="img"
            aria-label={t('gatewayPairMobile')}
          >
            <rect width={pairInfo.svg.size} height={pairInfo.svg.size} fill="#ffffff" />
            <path d={pairInfo.svg.path} fill="#000000" />
          </svg>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 180, flex: 1 }}>
          <strong style={{ fontSize: 13 }}>{pairInfo.label}</strong>
          <span style={muted}>
            {pairInfo.baseUrl}{pairInfo.connectIp ? ` (${pairInfo.connectIp})` : ''}
          </span>
          <span style={muted}>
            {remainingSec > 0
              ? t('gatewayPairHint').replace('{sec}', String(remainingSec))
              : t('gatewayPairExpired')}
          </span>
          <div style={row}>
            <button type="button" style={button} disabled={pairBusy} onClick={onRefresh}>
              {t('gatewayPairRefresh')}
            </button>
            <button type="button" style={button} disabled={remainingSec <= 0} onClick={onCopy}>
              {copied ? t('gatewayPairCopied') : t('gatewayPairCopy')}
            </button>
            <button type="button" style={button} disabled={remainingSec <= 0} onClick={onDownload}>
              {t('gatewayPairDownload')}
            </button>
            <button type="button" style={button} onClick={onClose}>
              {t('gatewayPairClose')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function downloadPairingFile(pairInfo) {
  if (!pairInfo?.uri) return
  const safeId = String(pairInfo.hostId || 'dsh-host').replace(/[^A-Za-z0-9_-]+/g, '-')
  downloadJsonFile(`${safeId}.dsh-pair.json`, {
    version: 1,
    uri: pairInfo.uri,
    hostId: pairInfo.hostId,
    label: pairInfo.label,
    baseUrl: pairInfo.baseUrl,
    ...(pairInfo.connectIp ? { connectIp: pairInfo.connectIp } : {}),
    expiresAt: pairInfo.expiresAt,
  })
}

function HostCard({ host, t, busy, hostAction, onAction, onEdit, onCreatePairingQr }) {
  const cardBusy = busy || Boolean(hostAction)
  const restarting = hostAction === 'restart'
  const state = t(`state_${host.state}`) === `state_${host.state}` ? host.state : t(`state_${host.state}`)
  const [pairInfo, setPairInfo] = useState(null)
  const [pairBusy, setPairBusy] = useState(false)
  const [pairErr, setPairErr] = useState('')
  const [copied, setCopied] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!pairInfo) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairInfo])

  const generateQr = async () => {
    if (!onCreatePairingQr || pairBusy) return
    setPairBusy(true)
    setPairErr('')
    setCopied(false)
    try {
      const res = await onCreatePairingQr(host)
      const svg = qrSvgPath(res.uri)
      setNowMs(Date.now())
      setPairInfo({ ...res, svg })
    } catch (err) {
      setPairErr(errorText(t, err?.code ?? err?.message))
    } finally {
      setPairBusy(false)
    }
  }

  const copyUri = async () => {
    if (!pairInfo?.uri) return
    try {
      await navigator.clipboard?.writeText(pairInfo.uri)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* ignore clipboard denial */ }
  }

  const remainingSec = pairInfo ? Math.max(0, Math.ceil((pairInfo.expiresAt - nowMs) / 1000)) : 0

  return (
    <section style={card}>
      <div style={row}>
        <span style={{
          width: 8, height: 8, borderRadius: '50%',
          background: host.state === 'connected' ? 'var(--dsw-alias-success, #3c3)' : 'var(--dsw-alias-label-tertiary)',
        }} />
        <strong>{host.kind === 'local' ? t('local') : host.label}</strong>
        <span style={muted}>{state}</span>
      </div>
      {host.kind === 'remote' && (
        <p style={muted}>
          {host.gatewayUrl || host.id}{host.connectIp ? ` · ${host.connectIp}` : ''}
        </p>
      )}
      {host.kind === 'local' && <p style={muted}>127.0.0.1:{host.localPort}</p>}
      {host.lastError && <p style={muted}>{errorText(t, host.lastError)}</p>}
      {host.kind === 'local' && (
        <div style={row}>
          <button
            type="button"
            style={button}
            disabled={cardBusy || !host.restartAvailable}
            title={host.restartAvailable ? undefined : t('localRestartUnavailable')}
            onClick={() => onAction('restart', host)}
          >
            {restarting ? t('restarting') : t('restart')}
          </button>
        </div>
      )}
      {host.kind === 'remote' && (
        <div style={row}>
          <button type="button" style={button} disabled={cardBusy} onClick={() => onEdit(host)}>{t('edit')}</button>
          <button type="button" style={button} disabled={cardBusy} onClick={() => onAction('retry', host)}>{t('retry')}</button>
          <button type="button" style={button} disabled={cardBusy} onClick={() => onAction('disconnect', host)}>{t('disconnect')}</button>
          <button
            type="button"
            style={button}
            disabled={cardBusy || !host.restartAvailable}
            title={host.restartAvailable ? undefined : t('restartUnavailable')}
            onClick={() => onAction('restart', host)}
          >
            {restarting ? t('restarting') : t('restart')}
          </button>
          {onCreatePairingQr && (
            <button
              type="button"
              style={button}
              disabled={cardBusy || pairBusy || host.state !== 'connected'}
              onClick={() => { void generateQr() }}
            >
              {pairInfo ? t('gatewayPairRefresh') : t('gatewayPairMobile')}
            </button>
          )}
          <button type="button" style={button} disabled={cardBusy} onClick={() => onAction('remove', host)}>{t('remove')}</button>
        </div>
      )}
      {pairErr && <p style={muted}>{pairErr}</p>}
      {pairInfo && (
        <PairingQrPanel
          pairInfo={pairInfo}
          remainingSec={remainingSec}
          pairBusy={pairBusy}
          copied={copied}
          onRefresh={() => { void generateQr() }}
          onCopy={() => { void copyUri() }}
          onDownload={() => downloadPairingFile(pairInfo)}
          onClose={() => { setPairInfo(null); setPairErr('') }}
          t={t}
        />
      )}
    </section>
  )
}

function defaultGatewayHost(gateway) {
  const saved = typeof gateway?.host === 'string' ? gateway.host.trim() : ''
  if (saved && (gateway?.enabled === true || saved !== '127.0.0.1')) return saved
  return gateway?.tailscaleIp || saved || '127.0.0.1'
}

function StandardGatewayCard({ gateway, t, busy, onSave, onCreatePairingQr }) {
  const defaultPort = gateway?.defaultPort ?? 28942
  const [form, setForm] = useState(() => ({
    enabled: gateway?.enabled === true,
    host: defaultGatewayHost(gateway),
    port: gateway?.port ?? defaultPort,
  }))
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [pairInfo, setPairInfo] = useState(null)
  const [pairBusy, setPairBusy] = useState(false)
  const [pairErr, setPairErr] = useState('')
  const [copied, setCopied] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!pairInfo) return
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairInfo])

  useEffect(() => {
    if (!gateway || dirty) return
    setForm({
      enabled: gateway.enabled === true,
      host: defaultGatewayHost(gateway),
      port: gateway.port ?? defaultPort,
    })
  }, [gateway, dirty, defaultPort])

  const stateKey = `gatewayState_${gateway?.state ?? 'stopped'}`
  const stateLabel = t(stateKey) === stateKey ? (gateway?.state ?? 'stopped') : t(stateKey)
  const listening = gateway?.state === 'listening'
  const unavailable = gateway?.available === false
  const proto = gateway?.protocol === 'https' ? 'https' : 'http'

  const submit = async () => {
    setPairInfo(null)
    setPairErr('')
    setSaving(true)
    try {
      const hostValue = String(form.host ?? '').trim() || gateway?.tailscaleIp || '127.0.0.1'
      const ok = await onSave({
        enabled: form.enabled,
        host: hostValue,
        port: Number(form.port),
        tagRemoteWorkspaces: true,
      })
      if (ok) {
        setDirty(false)
        if (form.enabled && onCreatePairingQr) {
          await generateQr()
        }
      }
    } finally {
      setSaving(false)
    }
  }

  const generateQr = async () => {
    if (!onCreatePairingQr || pairBusy) return
    setPairBusy(true)
    setPairErr('')
    setCopied(false)
    try {
      const res = await onCreatePairingQr()
      const svg = qrSvgPath(res.uri)
      setNowMs(Date.now())
      setPairInfo({ ...res, svg })
    } catch (err) {
      setPairErr(errorText(t, err?.code ?? err?.message))
    } finally {
      setPairBusy(false)
    }
  }

  const copyUri = async () => {
    if (!pairInfo?.uri) return
    try {
      await navigator.clipboard?.writeText(pairInfo.uri)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* ignore clipboard denial */ }
  }

  const remainingSec = pairInfo ? Math.max(0, Math.ceil((pairInfo.expiresAt - nowMs) / 1000)) : 0

  return (
    <section style={card}>
      <div style={row}>
        <span style={{
          width: 8, height: 8, borderRadius: '50%',
          background: listening ? 'var(--dsw-alias-success, #3c3)' : gateway?.state === 'error' ? 'var(--dsw-alias-danger, #e55)' : 'var(--dsw-alias-label-tertiary)',
        }} />
        <strong>{t('gatewayTitle')}</strong>
        <span style={muted}>{stateLabel}</span>
      </div>
      {listening && gateway?.boundPort != null && (
        <p style={muted}>
          {t('gatewayEndpoint')}: {proto}://{gateway.tailscaleDns || gateway.boundHost || gateway.host}:{gateway.boundPort}
          {gateway.boundHost && gateway.tailscaleDns && gateway.boundHost !== gateway.tailscaleDns ? ` (${gateway.boundHost})` : ''}
        </p>
      )}
      {listening && gateway?.tlsReady && gateway?.selfTestOk && (
        <p style={{ ...muted, color: gateway.firewallStatus === 'needs-permission' ? 'var(--dsw-alias-warning, #d97706)' : 'var(--dsw-alias-success, #3c3)' }}>
          {gateway.firewallStatus === 'needs-permission'
            ? t('gatewayReadyFirewallWarn').replace('{port}', String(gateway.boundPort ?? gateway.port))
            : t('gatewayReadySummary')}
          {gateway.cleanedCount > 0 ? ` · ${t('gatewayCleanedSummary').replace('{count}', String(gateway.cleanedCount))}` : ''}
        </p>
      )}
      {gateway?.lastError && <p style={muted}>{errorText(t, gateway.lastError)}</p>}
      <label style={{ ...row, fontSize: 13 }}>
        <input
          type="checkbox"
          disabled={busy || unavailable}
          checked={form.enabled}
          onChange={event => {
            const nextEnabled = event.target.checked
            const shouldAutoHost = nextEnabled && gateway?.tailscaleIp && (!String(form.host ?? '').trim() || String(form.host ?? '').trim() === '127.0.0.1')
            setDirty(true)
            setForm({ ...form, enabled: nextEnabled, ...(shouldAutoHost ? { host: gateway.tailscaleIp } : {}) })
          }}
        />
        <span>{t('gatewayEnabled')}</span>
      </label>
      <div style={row}>
        <label style={muted}>
          {t('gatewayHost')}
          <input
            style={{ ...input, marginLeft: 8, width: 150 }}
            disabled={busy || unavailable}
            value={form.host}
            placeholder={gateway?.tailscaleIp || '127.0.0.1'}
            onChange={event => { setDirty(true); setForm({ ...form, host: event.target.value }) }}
          />
        </label>
        {gateway?.tailscaleIp && String(form.host ?? '').trim() !== gateway.tailscaleIp && (
          <button
            type="button"
            style={button}
            disabled={busy || unavailable}
            onClick={() => { setDirty(true); setForm({ ...form, host: gateway.tailscaleIp }) }}
          >
            {t('gatewayUseTailscaleIp').replace('{ip}', gateway.tailscaleIp)}
          </button>
        )}
        <label style={muted}>
          {t('gatewayPort')}
          <input
            style={{ ...input, marginLeft: 8, width: 88 }}
            type="number"
            min={1024}
            max={65535}
            disabled={busy || unavailable}
            value={form.port}
            onChange={event => { setDirty(true); setForm({ ...form, port: event.target.value === '' ? '' : Number(event.target.value) }) }}
          />
        </label>
        {Number(form.port) !== defaultPort && (
          <button
            type="button"
            style={button}
            disabled={busy || unavailable}
            onClick={() => { setDirty(true); setForm({ ...form, port: defaultPort }) }}
          >
            {t('gatewayDefaultPort')}
          </button>
        )}
      </div>
      {Number.isInteger(Number(form.port)) && Number(form.port) >= 49152 && Number(form.port) <= 65535 && (
        <p style={{ ...muted, color: 'var(--dsw-alias-warning, #d97706)' }}>{t('gatewayPortDynamicRangeWarn')}</p>
      )}
      <div style={row}>
        <button
          type="button"
          style={button}
          disabled={busy || unavailable}
          onClick={() => { void submit() }}
        >
          {saving ? t('gatewayApplying') : t('gatewayApply')}
        </button>
        {listening && onCreatePairingQr && (
          <button
            type="button"
            style={button}
            disabled={busy || pairBusy}
            onClick={() => { void generateQr() }}
          >
            {pairInfo ? t('gatewayPairRefresh') : t('gatewayPairMobile')}
          </button>
        )}
      </div>
      {pairErr && <p style={muted}>{pairErr}</p>}
      {pairInfo && (
        <PairingQrPanel
          pairInfo={pairInfo}
          remainingSec={remainingSec}
          pairBusy={pairBusy}
          copied={copied}
          onRefresh={() => { void generateQr() }}
          onCopy={() => { void copyUri() }}
          onDownload={() => downloadPairingFile(pairInfo)}
          onClose={() => { setPairInfo(null); setPairErr('') }}
          t={t}
        />
      )}
    </section>
  )
}

export function RemoteHostsSection({ hostsApi, t }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [busyHosts, setBusyHosts] = useState(() => ({}))
  const [exportBusy, setExportBusy] = useState(false)
  const [draft, setDraft] = useState(null)
  const [editingId, setEditingId] = useState(null)
  const [fileError, setFileError] = useState('')
  const fileInputRef = useRef(null)
  const requests = useRef({ live: true, generation: 0, refreshing: false, mutating: false, exporting: false, hostOps: new Set() })

  const refresh = useCallback(async () => {
    const state = requests.current
    if (!state.live || state.refreshing || state.mutating) return
    state.refreshing = true
    const generation = state.generation
    try {
      const value = await hostsApi.call('status')
      if (!state.live || generation !== state.generation) return
      setData(value)
      setError('')
    } catch (reason) {
      if (!state.live || generation !== state.generation) return
      setError(errorText(t, reason.code ?? reason.message))
    } finally {
      state.refreshing = false
    }
  }, [hostsApi, t])

  useEffect(() => {
    const releaseInventory = hostsApi.mountStatusView?.()
    requests.current.live = true
    void refresh()
    let unsubPush
    let debounce
    const pushSubscribe = typeof globalThis.__DSH_BROWSER_HOST_HUB__?.subscribeHostInventory === 'function'
      ? globalThis.__DSH_BROWSER_HOST_HUB__.subscribeHostInventory
      : undefined
    if (pushSubscribe) {
      let firstPush = true
      unsubPush = pushSubscribe(pushedHosts => {
        if (firstPush) { firstPush = false; return }
        if (!requests.current.live) return
        let needsFullRefresh = false
        setData(prev => {
          if (!prev || !Array.isArray(prev.hosts) || !Array.isArray(pushedHosts)) {
            needsFullRefresh = true
            return prev
          }
          const byId = new Map(pushedHosts.map(h => [h.hostId ?? h.id, h]))
          if (prev.hosts.length !== byId.size || prev.hosts.some(h => !byId.has(h.id ?? h.hostId))) {
            needsFullRefresh = true
            return prev
          }
          let changed = false
          const nextHosts = prev.hosts.map(h => {
            const p = byId.get(h.id ?? h.hostId)
            if (!p) return h
            const nextRestartAvailable = h.kind === 'remote'
              ? (h.enabled !== false && p.state === 'connected')
              : h.restartAvailable
            if (p.state === h.state && p.label === h.label && nextRestartAvailable === h.restartAvailable) return h
            changed = true
            return { ...h, state: p.state, label: p.label, restartAvailable: nextRestartAvailable }
          })
          return changed ? { ...prev, hosts: nextHosts } : prev
        })
        if (needsFullRefresh) {
          if (debounce) clearTimeout(debounce)
          debounce = setTimeout(() => { debounce = undefined; void refresh() }, 150)
        }
      })
    }
    const timer = pushSubscribe ? undefined : setInterval(() => {
      if (document.visibilityState === 'visible') void refresh()
    }, 4000)
    return () => {
      if (timer !== undefined) clearInterval(timer)
      if (debounce) clearTimeout(debounce)
      if (unsubPush) { try { unsubPush() } catch {} }
      requests.current.live = false
      requests.current.generation++
      releaseInventory?.()
    }
  }, [refresh])

  const run = async (endpoint, payload, confirmText) => {
    const state = requests.current
    if (!state.live || state.mutating) return false
    if (confirmText && !window.confirm(confirmText)) return false
    state.mutating = true
    const generation = ++state.generation
    setBusy(true)
    try {
      const value = await hostsApi.call(endpoint, payload)
      if (!state.live || generation !== state.generation) return false
      setData(value)
      setError('')
      return true
    } catch (reason) {
      if (!state.live || generation !== state.generation) return false
      setError(errorText(t, reason.code ?? reason.message))
      return false
    } finally {
      state.mutating = false
      if (state.live) setBusy(false)
    }
  }

  const openAdd = () => {
    setEditingId(null)
    setFileError('')
    setError('')
    setDraft({
      pairingUri: '',
      label: '',
    })
  }

  const openEdit = host => {
    setEditingId(host.id)
    setFileError('')
    setError('')
    setDraft({
      label: host.label ?? '',
      gatewayUrl: host.gatewayUrl ?? '',
      connectIp: host.connectIp ?? '',
      enabled: host.enabled !== false,
    })
  }

  const onPairingTextChange = value => {
    setFileError('')
    const preview = previewPairingInput(value)
    setDraft(prev => ({
      ...prev,
      pairingUri: value,
      label: prev?.label ? prev.label : (preview?.label ?? ''),
    }))
  }

  const onImportPairingFile = async event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    try {
      const text = (await file.text()).trim()
      const preview = previewPairingInput(text)
      if (!preview) {
        setFileError(t('pairingFileInvalid'))
        return
      }
      let normalizedUri = text
      if (text.startsWith('{')) {
        const parsed = JSON.parse(text)
        if (typeof parsed?.uri === 'string' && parsed.uri.trim()) normalizedUri = parsed.uri.trim()
      }
      setFileError('')
      setDraft(prev => ({
        ...prev,
        pairingUri: normalizedUri,
        label: prev?.label ? prev.label : preview.label,
      }))
    } catch {
      setFileError(t('pairingFileInvalid'))
    }
  }

  const saveDraft = async () => {
    if (!draft) return
    if (editingId === null) {
      const pairingUri = String(draft.pairingUri ?? '').trim()
      if (!pairingUri) return
      const payload = { pairingUri }
      const label = String(draft.label ?? '').trim()
      if (label) payload.label = label
      if (await run('add', payload)) {
        setDraft(null)
        setFileError('')
      }
      return
    }
    const payload = {
      hostId: editingId,
      label: String(draft.label ?? '').trim(),
      gatewayUrl: String(draft.gatewayUrl ?? '').trim(),
      connectIp: String(draft.connectIp ?? '').trim(),
      enabled: draft.enabled !== false,
    }
    if (await run('update', payload)) {
      setDraft(null)
      setEditingId(null)
    }
  }

  const runHostAction = async (endpoint, hostId, confirmText) => {
    const state = requests.current
    if (!state.live || state.mutating || state.hostOps.has(hostId)) return false
    if (confirmText && !window.confirm(confirmText)) return false
    state.hostOps.add(hostId)
    setBusyHosts(prev => ({ ...prev, [hostId]: endpoint }))
    try {
      const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(25_000)
        : undefined
      const value = await hostsApi.call(endpoint, { hostId }, signal)
      if (!state.live) return false
      setData(prev => {
        if (!prev || !Array.isArray(value?.hosts)) return value
        const byId = new Map(value.hosts.map(h => [h.id, h]))
        const mergedHosts = prev.hosts.map(h => {
          if (h.id !== hostId && state.hostOps.has(h.id)) return h
          return byId.get(h.id) ?? h
        })
        return { ...value, hosts: mergedHosts }
      })
      setError('')
      return true
    } catch (reason) {
      if (!state.live) return false
      setError(errorText(t, reason.code ?? reason.message))
      return false
    } finally {
      state.hostOps.delete(hostId)
      if (state.live) {
        setBusyHosts(prev => {
          if (!(hostId in prev)) return prev
          const next = { ...prev }
          delete next[hostId]
          return next
        })
      }
    }
  }

  const onAction = (action, host) => {
    if (action === 'restart') return runHostAction('restart', host.id, t('restartConfirm').replace('{label}', host.label))
    if (action === 'retry' || action === 'disconnect') return runHostAction(action, host.id)
    if (action === 'remove') return run('remove', { hostId: host.id }, t('removeConfirm').replace('{label}', host.label))
    return run(action, { hostId: host.id })
  }

  const exportDiagnostics = async () => {
    const state = requests.current
    if (!state.live || state.mutating || state.exporting) return
    state.exporting = true
    setExportBusy(true)
    try {
      const serverDiagnostics = await hostsApi.call('exportDiagnostics', {})
      if (!state.live) return
      downloadJsonFile('dsh-remote-diagnostics.json', { ...serverDiagnostics, browser: browserDiagnosticsSnapshot() })
      setError('')
    } catch (reason) {
      if (!state.live) return
      setError(errorText(t, reason.code ?? reason.message))
    } finally {
      state.exporting = false
      if (state.live) setExportBusy(false)
    }
  }

  const pageBusy = busy || exportBusy
  const addPreview = draft && editingId === null ? previewPairingInput(draft.pairingUri) : null

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 640, color: 'var(--dsw-alias-label-primary)' }}>
      <h2 style={{ margin: 0, fontSize: 16 }}>{t('title')}</h2>
      <p style={muted}>{t('intro')}</p>
      <p style={muted}>{t('diagnosticsScope')}</p>
      <button
        type="button"
        disabled={pageBusy}
        style={{ ...button, alignSelf: 'flex-start' }}
        onClick={() => { void exportDiagnostics() }}
      >
        {exportBusy ? t('exportDiagnosticsBusy') : t('exportDiagnostics')}
      </button>
      {error && <p style={muted}>{error}</p>}
      {(data?.hosts ?? []).map(host => (
        <HostCard
          key={host.id}
          host={host}
          t={t}
          busy={pageBusy}
          hostAction={busyHosts[host.id]}
          onAction={onAction}
          onEdit={openEdit}
          onCreatePairingQr={host.kind === 'remote' ? target => hostsApi.call('createPairingQr', { hostId: target.id }) : undefined}
        />
      ))}
      {data?.standardGateway && (
        <StandardGatewayCard
          gateway={data.standardGateway}
          t={t}
          busy={pageBusy}
          onSave={payload => run('updateStandardGateway', payload)}
          onCreatePairingQr={() => hostsApi.call('createPairingQr', {})}
        />
      )}
      {draft ? (
        <section style={card}>
          <strong>{editingId === null ? t('add') : t('edit')}</strong>
          {editingId === null ? (
            <>
              <p style={muted}>{t('addHint')}</p>
              <div style={row}>
                <button
                  type="button"
                  style={button}
                  disabled={pageBusy}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {t('pairingImportFile')}
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".json,.dsh-pair.json,application/json"
                  style={{ display: 'none' }}
                  onChange={event => { void onImportPairingFile(event) }}
                />
              </div>
              <label style={{ ...muted, display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span>{t('pairingInput')}</span>
                <textarea
                  style={{ ...input, width: '100%', boxSizing: 'border-box', minHeight: 62, resize: 'vertical', fontFamily: 'monospace', fontSize: 12 }}
                  disabled={pageBusy}
                  placeholder={t('pairingPlaceholder')}
                  value={draft.pairingUri}
                  onChange={event => onPairingTextChange(event.target.value)}
                />
              </label>
              {fileError && <p style={muted}>{fileError}</p>}
              {addPreview && (
                <p style={muted}>
                  {t('pairingPreview').replace('{label}', addPreview.label).replace('{url}', addPreview.url)}
                  {addPreview.ip ? ` (${addPreview.ip})` : ''}
                </p>
              )}
              <label style={muted}>
                {t('labelOptional')}
                <input
                  style={{ ...input, marginLeft: 8, width: 220 }}
                  disabled={pageBusy}
                  value={draft.label}
                  onChange={event => setDraft({ ...draft, label: event.target.value })}
                />
              </label>
            </>
          ) : (
            <>
              <label style={muted}>
                {t('label')}
                <input
                  style={{ ...input, marginLeft: 8, width: 220 }}
                  disabled={pageBusy}
                  value={draft.label}
                  onChange={event => setDraft({ ...draft, label: event.target.value })}
                />
              </label>
              <label style={muted}>
                {t('gatewayUrl')}
                <input
                  style={{ ...input, marginLeft: 8, width: 320 }}
                  disabled={pageBusy}
                  value={draft.gatewayUrl}
                  placeholder="https://host.tailnet.ts.net:58942"
                  onChange={event => setDraft({ ...draft, gatewayUrl: event.target.value })}
                />
              </label>
              <label style={muted}>
                {t('connectIp')}
                <input
                  style={{ ...input, marginLeft: 8, width: 200 }}
                  disabled={pageBusy}
                  value={draft.connectIp}
                  placeholder={t('connectIpPlaceholder')}
                  onChange={event => setDraft({ ...draft, connectIp: event.target.value })}
                />
              </label>
              <label style={{ ...row, fontSize: 13 }}>
                <input
                  type="checkbox"
                  disabled={pageBusy}
                  checked={draft.enabled}
                  onChange={event => setDraft({ ...draft, enabled: event.target.checked })}
                />
                <span>{t('enabled')}</span>
              </label>
            </>
          )}
          <div style={row}>
            <button
              type="button"
              style={button}
              disabled={pageBusy || (editingId === null ? !addPreview : !String(draft.gatewayUrl ?? '').trim())}
              onClick={() => { void saveDraft() }}
            >
              {editingId === null ? t('addSubmit') : t('save')}
            </button>
            <button type="button" style={button} disabled={pageBusy} onClick={() => { setDraft(null); setEditingId(null); setFileError('') }}>
              {t('cancel')}
            </button>
          </div>
        </section>
      ) : (
        <button type="button" disabled={pageBusy} style={{ ...button, alignSelf: 'flex-start' }} onClick={openAdd}>
          {t('add')}
        </button>
      )}
    </div>
  )
}
