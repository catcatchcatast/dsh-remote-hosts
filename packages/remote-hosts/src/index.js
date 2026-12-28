// Public change history: docs/PUBLIC-CHANGES.md
import * as bootstrap from '../lib/modules/mobile-bootstrap-rc1/index.js'
import * as interactions from '../lib/modules/mobile-interactions-compat-rc1/index.js'
import * as carriers from '../lib/modules/rc1-host-carriers/index.js'
import * as hub from '../lib/modules/browser-host-hub-rc1/index.js'
import * as settings from '../lib/modules/remote-hosts-settings-rc1/index.js'
import * as memoryGuard from '../lib/modules/session-memory-guard-rc1/index.js'

const OPTIONAL_MOBILE_MODULES = Object.freeze([
  { name: 'mobile-controller-compat-rc1', specifier: '../lib/modules/mobile-controller-compat-rc1/index.js' },
  { name: 'mobile-session-sync-rc1', specifier: '../lib/modules/mobile-session-sync-rc1/index.js' },
  { name: 'mobile-stream-compat-rc1', specifier: '../lib/modules/mobile-stream-compat-rc1/index.js' },
  { name: 'mobile-file-transfer-compat-rc1', specifier: '../lib/modules/file-upload-compat-rc1/mobile.js' },
])

export const name = 'remote-hosts'
export const modules = Object.freeze({ bootstrap, interactions, carriers, hub, settings, memoryGuard })
export function apply(ctx, config = {}) {
  const followedLocalSessions = new Map()
  const followLocalSessionListeners = new Set()
  for (const plugin of Object.values(modules)) {
    const options = config.modules?.[plugin.name]
    if (options === false) continue
    const base = options && typeof options === 'object' ? options : {}
    const pluginConfig = (plugin === hub || plugin === memoryGuard)
      ? { followedLocalSessions, followLocalSessionListeners, ...base }
      : base
    ctx.plugin(plugin, pluginConfig)
  }
  const mobileEnabled = config.mobile === true
  for (const entry of OPTIONAL_MOBILE_MODULES) {
    const options = config.modules?.[entry.name]
    const explicitlyEnabled = options === true || options?.enabled === true
    if (!explicitlyEnabled && (!mobileEnabled || options === false)) continue
    import(entry.specifier).then(plugin => {
      ctx.plugin(plugin, options && typeof options === 'object' ? options : {})
    }).catch(error => {
      console.warn(`DSH_OPTIONAL_MOBILE_MODULE_UNAVAILABLE ${entry.name}: ${error?.code ?? error?.message ?? 'missing'}`)
    })
  }
}
