// Public change history: docs/PUBLIC-CHANGES.md
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createDispatcher, CHANNEL } from './dispatch.js'
import { storePath } from './store.js'

export const name = 'remote-hosts-settings-rc1'
export const inject = ['webServer', 'runtimeInterface', 'remoteHostsControl']

function helperReadable(port) {
  try {
    return existsSync(join(homedir(), '.dsh-mobile', `bootstrap-${port}.json`))
  } catch {
    return false
  }
}

function linuxSystemdRestart() {
  const env = { ...process.env }
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function') {
    env.XDG_RUNTIME_DIR = `/run/user/${process.getuid()}`
  }
  setTimeout(() => {
    try {
      const child = spawn('systemctl', ['--user', 'restart', '--no-block', 'dsh-web.service'], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      })
      child.unref?.()
    } catch { /* ignore spawn error after reply */ }
  }, 150).unref?.()
}

export function apply(ctx) {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('HOST_UNAVAILABLE')
  const control = ctx.remoteHostsControl
  const dispatch = createDispatcher({
    seedTargets: control.getConfiguredTargets(),
    webPort: ctx.webServer.port,
    storeFile: storePath(),
    helperReadable,
    control,
    standardGatewayControl: () => ctx.get?.('standardGatewayControl'),
    localRuntime: ctx.runtimeInterface.localRuntime,
    localRestartFallback: process.platform === 'linux' ? linuxSystemdRestart : undefined,
    diagnostics: ctx.runtimeInterface.diagnostics,
  })
  if (typeof ctx.runtimeInterface?.registerManagementRpc !== 'function') throw new TypeError('management interface is required')
  return ctx.effect(() => {
    void dispatch.boot().catch(() => {})
    const stopGatewayWatch = typeof ctx.inject === 'function'
      ? ctx.inject(['standardGatewayControl'], () => { void dispatch.hydrateStandardGateway?.().catch(() => {}) })
      : undefined
    const stopRpc = ctx.runtimeInterface.registerManagementRpc({
      channel: CHANNEL,
      dispatch: ({ method, params, signal }) => dispatch(method, params, signal),
    })
    return () => {
      try { dispatch.dispose?.() } catch { /* ignore */ }
      try { typeof stopGatewayWatch === 'function' ? stopGatewayWatch() : stopGatewayWatch?.dispose?.() } catch { /* ignore */ }
      stopRpc?.()
    }
  }, 'remote-hosts-settings-rc1: rpc')
}
