// Public change history: docs/PUBLIC-CHANGES.md
import { Fragment, createElement, useEffect, useRef } from 'react'

/** Parse a `file:` URI into a Host file path and optional 1-based line number. */
export function parseFileUri(href) {
  if (typeof href !== 'string' || !/^file:/i.test(href.trim())) return undefined
  let url
  try { url = new URL(href.trim()) } catch { return undefined }
  if (url.protocol !== 'file:' || url.search !== '') return undefined
  const host = url.hostname
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { return undefined }
  if (!pathname || /[\u0000-\u001f\u007f]/.test(pathname)) return undefined
  let path
  if (host && host.toLowerCase() !== 'localhost') {
    if (/[\u0000-\u001f\u007f]/.test(host)) return undefined
    path = `//${host}${pathname.startsWith('/') ? pathname : '/' + pathname}`
  } else if (/^\/[A-Za-z]:\//.test(pathname)) {
    path = pathname.slice(1)
  } else {
    path = pathname
  }
  const suffixMatch = url.hash === '' ? /:(\d+)(?::\d+|-(\d+))?$/.exec(path) : null
  if (suffixMatch !== null) path = path.slice(0, -suffixMatch[0].length)
  if (!path) return undefined
  const lineMatch = suffixMatch ?? (url.hash ? /^#L(\d+)(?:-L(\d+))?$/.exec(url.hash) : null)
  if (lineMatch === null) return { path }
  const start = Number(lineMatch[1])
  const end = lineMatch[2] === undefined ? start : Number(lineMatch[2])
  return !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start
    ? { path }
    : { path, line: start }
}

/** Handle clicks on `file:` anchors inside a Chat flow via the Session's official `openFile`. */
export function handleChatFileLinkClick(event, container, openFile) {
  if (!event || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false
  if (typeof openFile !== 'function') return false
  const anchor = event.target?.closest?.('a[href]')
  if (!anchor || (container && typeof container.contains === 'function' && !container.contains(anchor))) return false
  const parsed = parseFileUri(anchor.getAttribute?.('href'))
  if (parsed === undefined) return false
  event.preventDefault?.()
  openFile(parsed.path, parsed.line === undefined ? undefined : { line: parsed.line })
  return true
}

/** Handle right-click (`contextmenu`) on `file:` anchors inside a Chat flow via official `ctx.contextMenus`. */
export function handleChatFileLinkContextMenu(event, container, { sessionId, resolveFilePath, contextMenus } = {}) {
  if (!event || event.defaultPrevented || typeof contextMenus?.open !== 'function') return false
  if (typeof sessionId !== 'string' || sessionId.length === 0) return false
  const anchor = event.target?.closest?.('a[href]')
  if (!anchor || (container && typeof container.contains === 'function' && !container.contains(anchor))) return false
  const parsed = parseFileUri(anchor.getAttribute?.('href'))
  if (parsed === undefined) return false
  const resolvedPath = typeof resolveFilePath === 'function' ? resolveFilePath(parsed.path) : parsed.path
  if (typeof resolvedPath !== 'string' || resolvedPath.length === 0) return false
  event.preventDefault?.()
  event.stopPropagation?.()
  anchor.focus?.({ preventScroll: true })
  const rect = (event.clientX === 0 && event.clientY === 0 && typeof anchor.getBoundingClientRect === 'function')
    ? anchor.getBoundingClientRect()
    : undefined
  const x = rect?.left ?? event.clientX ?? 0
  const y = rect?.bottom ?? event.clientY ?? 0
  contextMenus.open(
    {
      kind: 'file',
      value: {
        sessionId,
        path: resolvedPath,
        ...(parsed.line === undefined ? {} : { line: parsed.line }),
      },
    },
    { x, y },
  )
  return true
}

/** Route `file:` links inside official chat markdown to the Session's right-sidebar `openFile` and official file context menu. */
export function installChatFileLinks(ctx) {
  let contextMenus
  if (typeof ctx.inject === 'function') {
    ctx.inject(['contextMenus'], scope => {
      const service = typeof scope.get === 'function' ? scope.get('contextMenus') : scope.contextMenus
      contextMenus = service
      return () => { if (contextMenus === service) contextMenus = undefined }
    })
  }
  ctx.slots.inject('conversation.chat.node', () => {
    const entry = ctx.slots.entries('conversation.chat.flow').find(item => item.children?.['conversation.chat.node'])
    if (!entry?.component) return
    const OfficialFlow = entry.component
    function ChatFileLinks(props) {
      const anchorRef = useRef(null)
      const openFileRef = useRef(undefined)
      const sessionIdRef = useRef(undefined)
      const resolveFilePathRef = useRef(undefined)
      openFileRef.current = props?.openFile
      sessionIdRef.current = props?.sessionId
      resolveFilePathRef.current = props?.resolveFilePath
      useEffect(() => {
        const container = anchorRef.current?.closest?.('[data-chat-flow]') ?? anchorRef.current?.parentElement
        if (!container || typeof container.addEventListener !== 'function') return
        const onClick = event => { handleChatFileLinkClick(event, container, openFileRef.current) }
        const onContextMenu = event => {
          handleChatFileLinkContextMenu(event, container, {
            sessionId: sessionIdRef.current,
            resolveFilePath: resolveFilePathRef.current,
            contextMenus,
          })
        }
        container.addEventListener('click', onClick)
        container.addEventListener('contextmenu', onContextMenu)
        return () => {
          container.removeEventListener('click', onClick)
          container.removeEventListener('contextmenu', onContextMenu)
        }
      }, [])
      return createElement(
        Fragment,
        null,
        createElement(OfficialFlow, props),
        createElement('span', {
          ref: anchorRef,
          hidden: true,
          'aria-hidden': 'true',
          style: { display: 'none' },
        }),
      )
    }
    Object.defineProperty(ChatFileLinks, 'name', { value: 'ChatFileLinks' })
    entry.component = ChatFileLinks
    return () => { if (entry.component === ChatFileLinks) entry.component = OfficialFlow }
  })
}
