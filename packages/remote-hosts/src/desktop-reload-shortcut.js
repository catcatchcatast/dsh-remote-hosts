// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261216-110500-desktop-ctrl-r-sidebar-recovery-7a4b9e21
// CHG-20261216-212200-desktop-ctrl-r-shortcuts-bridge-3e91c4a8

/**
 * Surfaces where Ctrl+R has native meaning (terminal reverse-i-search,
 * shortcut capture, or embedded right-sidebar tool/browser panes) and must
 * not trigger a full desktop page reload.
 */
export const DESKTOP_RELOAD_IGNORE_SELECTOR = [
  '.xterm',
  '[data-terminal-pane]',
  '[data-sidebar-terminal]',
  '[data-shortcut-recorder]',
  '[data-recording="true"]',
  '[data-sidebar-right-session]',
  '[data-dockkit-host]',
].join(', ')

const PAGE_REFRESH_COMMAND_ID = 'page.refresh'
const WRAPPED_RESOLVE = Symbol.for('dsh.remote-hosts.desktop-reload-page-refresh')

function matchesIgnoredSurface(node) {
  if (!node) return false
  const element = typeof node.closest === 'function' ? node : node.parentElement
  return typeof element?.closest === 'function' && Boolean(element.closest(DESKTOP_RELOAD_IGNORE_SELECTOR))
}

/**
 * Return true when a bubble-phase keydown event is an unclaimed Ctrl+R that
 * should reload the desktop webview (fallback when `page.refresh` is unbound
 * or shortcuts service is unavailable).
 */
export function shouldHandleDesktopReload(event, hostDocument = globalThis?.document) {
  if (!event || event.defaultPrevented || event.repeat || event.isComposing) return false
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  if (key !== 'r') return false
  if (matchesIgnoredSurface(event.target) || matchesIgnoredSurface(hostDocument?.activeElement)) return false
  return true
}

/**
 * Return true when Desktop `shortcuts` dispatched `page.refresh` from keyboard
 * outside any refreshable right-sidebar pane, terminal, modal, or iframe/webview.
 */
export function shouldFallbackPageRefreshToReload(context, runtime, hostDocument = globalThis?.document) {
  if (runtime !== 'desktop') return false
  if (!context || context.source !== undefined) return false
  if (context.region === 'terminal') return false
  if (context.modal !== null && context.modal !== undefined) return false
  if (matchesIgnoredSurface(context.target) || matchesIgnoredSurface(hostDocument?.activeElement)) return false
  return true
}

/**
 * Wrap official `page.refresh` command's `resolve()` on Desktop so Ctrl+R
 * (which Electron main `before-input-event` intercepts and routes straight to
 * `shortcuts.registry.dispatch`) reloads the main window whenever no
 * right-sidebar pane handles it. Restores the exact original resolver on dispose.
 */
export function installShortcutsPageRefreshFallback(shortcuts, options = {}) {
  const commands = shortcuts?.registry?.commands
  if (!commands || typeof commands.get !== 'function') return () => {}
  const win = options.hostWindow ?? globalThis?.window
  const doc = options.hostDocument ?? win?.document ?? globalThis?.document
  const reload = typeof options.reload === 'function'
    ? options.reload
    : () => { win?.location?.reload?.() }

  let patchedCommand = null
  let originalResolve = null
  let wrappedResolve = null

  const restore = () => {
    if (patchedCommand && wrappedResolve && patchedCommand.resolve === wrappedResolve && originalResolve) {
      patchedCommand.resolve = originalResolve
    }
    patchedCommand = null
    originalResolve = null
    wrappedResolve = null
  }

  const sync = () => {
    const cmd = commands.get(PAGE_REFRESH_COMMAND_ID)
    if (!cmd || typeof cmd.resolve !== 'function') {
      restore()
      return
    }
    if (cmd === patchedCommand && cmd.resolve === wrappedResolve) return
    if (cmd.resolve[WRAPPED_RESOLVE]) return
    restore()
    const baseResolve = cmd.resolve
    const nextResolve = context => {
      const result = baseResolve.call(cmd, context)
      if (result?.status === 'handled') return result
      if (shouldFallbackPageRefreshToReload(context, shortcuts.runtime, doc)) {
        return {
          status: 'handled',
          run: () => { reload() },
        }
      }
      return result
    }
    Object.defineProperty(nextResolve, WRAPPED_RESOLVE, { value: true })
    cmd.resolve = nextResolve
    patchedCommand = cmd
    originalResolve = baseResolve
    wrappedResolve = nextResolve
  }

  sync()
  const unsubscribe = typeof shortcuts?.catalog?.subscribe === 'function'
    ? shortcuts.catalog.subscribe(sync)
    : null

  return () => {
    try { unsubscribe?.() } finally { restore() }
  }
}

/**
 * Enable Ctrl+R -> location.reload() in the Electron desktop renderer without
 * touching official app.asar:
 * 1. Primary path (Desktop): wrap official `shortcuts` `page.refresh` fallback
 *    so Electron's main-process `before-input-event` Ctrl+R triggers full page
 *    reload when focus is not in a refreshable right-sidebar pane or terminal.
 * 2. Fallback path: bubble-phase `keydown` listener if `page.refresh` is
 *    unbound or `shortcuts` service is absent.
 */
export function installDesktopReloadShortcut(ctx, options = {}) {
  const mountKeydown = () => {
    const win = options.hostWindow ?? globalThis?.window
    const doc = options.hostDocument ?? win?.document ?? globalThis?.document
    if (!win || typeof win.addEventListener !== 'function' || typeof win.removeEventListener !== 'function') {
      return () => {}
    }
    const reload = typeof options.reload === 'function'
      ? options.reload
      : () => { win.location?.reload?.() }
    const onKeyDown = event => {
      if (!shouldHandleDesktopReload(event, doc)) return
      event.preventDefault?.()
      event.stopPropagation?.()
      reload()
    }
    // Bubble phase so official handlers or focused controls calling preventDefault() win.
    win.addEventListener('keydown', onKeyDown, false)
    return () => {
      win.removeEventListener('keydown', onKeyDown, false)
    }
  }

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(mountKeydown, 'remote-hosts: desktop Ctrl+R page reload keydown fallback')
    if (typeof ctx.inject === 'function') {
      ctx.inject(['shortcuts'], scope => {
        scope.effect(
          () => installShortcutsPageRefreshFallback(scope.get('shortcuts'), options),
          'remote-hosts: desktop Ctrl+R page.refresh shortcut fallback',
        )
      })
    }
    return
  }
  return mountKeydown()
}
