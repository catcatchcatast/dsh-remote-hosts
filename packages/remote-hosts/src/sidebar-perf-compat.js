// Public change history: docs/PUBLIC-CHANGES.md
// CHG-20261216-101800-sidebar-perf-quietbars-cv-auto-6e3a8c12

export const SIDEBAR_PERF_STYLE_ATTR = 'data-dsh-remote-sidebar-perf'

/**
 * Mitigate two 0.3.0-rc.2 sidebar rendering bottlenecks without modifying official core:
 *
 * 1. Plan A (quietBars inherited @property storm):
 *    Official `dsh-client-ui-sidebar` toggles `.wtg9ga_quietBars` on the sidebar root
 *    on pointer enter/leave, transitioning inherited `@property --dsh-scrollbar-thumb*`.
 *    Because Blink cannot GPU-composite inherited custom property transitions, every
 *    frame of the 0.2s fade recalculates all ~7,000 sidebar DOM nodes (58-78ms/frame).
 *    Pinning the inherited values and disabling the transition (except during explicit
 *    `[data-sidebar-animating]` width animations) drops those recalcs to zero.
 *
 * 2. Plan B (off-screen sidebar treeitem virtualization):
 *    Official `dsh-client-ui-workspace` renders all session/project rows in DOM without
 *    a virtualizer. Each `[role="treeitem"]` is an independent leaf row (`height: 32px`;
 *    search result rows `min-height: 48px`) and context menus render in top-level portals.
 *    Applying `content-visibility: auto` with exact intrinsic block sizes lets Blink skip
 *    style, layout, paint, and commit for off-screen rows (~95% of sidebar DOM).
 */
export const SIDEBAR_PERF_CSS = [
  '[class*="_quietBars"] {',
  '  --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2) !important;',
  '  --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2) !important;',
  '}',
  '[class*="_quietBars"]:not([data-sidebar-animating]) {',
  '  transition: none !important;',
  '}',
  '[data-sidebar-list-area] [role="treeitem"] {',
  '  content-visibility: auto;',
  '  contain-intrinsic-block-size: auto 32px;',
  '  overflow-clip-margin: 4px;',
  '}',
  '[data-sidebar-list-area] [role="treeitem"][class*="_searchResultRow"] {',
  '  contain-intrinsic-block-size: auto 48px;',
  '}',
].join('\n')

/**
 * Install the disposable sidebar performance stylesheet into `document.head`.
 */
export function installSidebarPerfCompat(ctx, hostDocument = globalThis?.document) {
  const mount = () => {
    const doc = hostDocument ?? globalThis?.document
    const head = doc?.head
    if (!doc || !head || typeof doc.createElement !== 'function') return () => {}

    if (typeof doc.querySelectorAll === 'function') {
      for (const stale of doc.querySelectorAll(`style[${SIDEBAR_PERF_STYLE_ATTR}="1"]`)) {
        stale.remove?.()
      }
    }

    const style = doc.createElement('style')
    style.setAttribute?.(SIDEBAR_PERF_STYLE_ATTR, '1')
    style.textContent = SIDEBAR_PERF_CSS
    head.appendChild(style)

    return () => {
      if (typeof style.remove === 'function') {
        style.remove()
      } else if (style.parentNode && typeof style.parentNode.removeChild === 'function') {
        style.parentNode.removeChild(style)
      }
    }
  }

  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(mount, 'remote-hosts: sidebar quietBars and content-visibility performance compatibility')
    return
  }
  return mount()
}
