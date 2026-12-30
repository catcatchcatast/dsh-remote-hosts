// Public change history: docs/PUBLIC-CHANGES.md
const CONNECTION_PREFIX = 'HOST_CONNECTION_FAILED_'
const PUBLIC_CODES = new Set([
  'HOST_ID_INVALID',
  'HOST_TRANSPORT_INVALID',
  'HOST_GATEWAY_URL_INVALID',
  'HOST_TOKEN_FILE_REQUIRED',
  'HOST_PORT_INVALID',
  'HOST_RUNTIME_INVALID',
  'DUPLICATE_HOST_TARGET',
  'HOST_NOT_FOUND',
  'HOST_LOCAL_READONLY',
  'HOST_RESTART_PARAMS_INVALID',
  'PAIRING_URI_INVALID',
  'PAIRING_CODE_INVALID',
  'PAIRING_NODE_FORBIDDEN',
  'PAIRING_RATE_LIMITED',
  'PAIRING_UNREACHABLE',
  'PAIRING_SCOPE_INVALID',
  'GATEWAY_PORT_INVALID',
  'GATEWAY_HOST_INVALID',
  'GATEWAY_PORT_OCCUPIED',
  'GATEWAY_PORT_RESERVED',
  'GATEWAY_PORT_PERMISSION_DENIED',
  'GATEWAY_LISTEN_FAILED',
  'GATEWAY_UNAVAILABLE',
  'GATEWAY_TAILSCALE_UNAVAILABLE',
  'GATEWAY_TAILSCALE_HTTPS_DISABLED',
  'GATEWAY_TLS_CERT_PERMISSION_DENIED',
  'GATEWAY_TLS_CERT_FAILED',
  'GATEWAY_TLS_FILES_REQUIRED',
  'GATEWAY_TLS_FILES_MISSING',
  'GATEWAY_TLS_FILES_EMPTY',
  'GATEWAY_SELF_TEST_FAILED',
  'GATEWAY_FIREWALL_BLOCKED',
  'LOCAL_RESTART_UNAVAILABLE',
  'LOCAL_RESTART_DESCRIPTOR_INVALID',
  'LOCAL_RESTART_DESCRIPTOR_FIELDS',
  'LOCAL_RESTART_DESCRIPTOR_IDENTITY',
  'LOCAL_RESTART_BROKER_FAILED',
  'LOCAL_RESTART_READY_TIMEOUT',
  'LOCAL_RESTART_APP_EXIT_FAILED',
  'LOCAL_RESTART_FAILED',
  'LOCAL_RESTART_PORT_UNKNOWN',
  'LOCAL_RESTART_PORT_OCCUPIED',
  'LOCAL_RESTART_LAUNCH_FAILED',
  'LOCAL_RESTART_EXIT_TIMEOUT',
  'LOCAL_RESTART_EXIT_FAILED',
  'MANAGED_RUNTIME_BUSY',
  'RESTART_UNSUPPORTED',
  'RESTART_FAILED',
  'BOOTSTRAP_READ',
  'AUTHENTICATION',
  `${CONNECTION_PREFIX}BOOTSTRAP_READ`,
  `${CONNECTION_PREFIX}AUTHENTICATION`,
])

export function publicErrorCode(error) {
  const message = error instanceof Error ? error.message : String(error)
  if (PUBLIC_CODES.has(message)) return message
  if (message.startsWith(CONNECTION_PREFIX)) {
    const stage = message.slice(CONNECTION_PREFIX.length)
    if (stage === 'BOOTSTRAP_READ' || stage === 'AUTHENTICATION') {
      return message
    }
  }
  return 'HOST_UNAVAILABLE'
}

export function publicHost(record) {
  if (record.kind === 'local') {
    return {
      id: 'local',
      kind: 'local',
      label: record.label ?? 'Local',
      state: record.state ?? 'offline',
      lastError: record.lastError ?? null,
      localPort: record.localPort,
      helperReadable: record.helperReadable === true,
      restartAvailable: record.restartAvailable === true,
      ...(typeof record.restartState === 'string' ? { restartState: record.restartState } : {}),
      enabled: true,
    }
  }
  return {
    id: record.id,
    kind: 'remote',
    label: record.label,
    transport: 'gateway',
    ...(typeof record.gatewayUrl === 'string' && record.gatewayUrl ? { gatewayUrl: record.gatewayUrl } : {}),
    ...(typeof record.connectIp === 'string' && record.connectIp ? { connectIp: record.connectIp } : {}),
    state: record.enabled === false ? 'disabled' : (record.state ?? 'offline'),
    lastError: record.lastError ?? null,
    remotePort: record.remotePort ?? null,
    ...(record.runtime === 'desktop' ? { runtime: 'desktop' } : {}),
    enabled: record.enabled !== false,
    restartAvailable: record.enabled !== false && record.state === 'connected',
    helperReadable: record.helperReadable === true,
  }
}
