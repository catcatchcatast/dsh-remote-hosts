// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261216-110500-desktop-ctrl-r-sidebar-recovery-7a4b9e21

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

function matchesIgnoredSurface(node) {
  if (!node) return false
  const element = typeof node.closest === 'function' ? node : node.parentElement
  return typeof element?.closest === 'function' && Boolean(element.closest(DESKTOP_RELOAD_IGNORE_SELECTOR))
}

/**
 * Return true when a bubble-phase keydown event is an unclaimed Ctrl+R that
 * should reload the desktop webview.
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
 * Bind Ctrl+R -> location.reload() in the Electron desktop renderer without
 * touching official app.asar menus or interfering with terminal/editor bindings.
 */
export function installDesktopReloadShortcut(ctx, options = {}) {
  const mount = () => {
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
    ctx.effect(mount, 'remote-hosts: desktop Ctrl+R page reload shortcut')
    return
  }
  return mount()
}
