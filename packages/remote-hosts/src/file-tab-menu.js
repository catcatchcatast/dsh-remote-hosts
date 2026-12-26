// Public change history: docs/PUBLIC-CHANGES.md
import { createElement, useSyncExternalStore } from 'react'
import { MenuItemButton, IconFolderOpenOutlineRegular, IconRightUpOutlineRegular, IconGlobeOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives'

function createSnapshotStore(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    set(next) { if (Object.is(value, next)) return; value = next; for (const listener of [...listeners]) listener() },
  }
}

const NS = 'remote-hosts.file-tab-menu'

export function fileTabSession(tab) {
  return fileAddressSession(tab.contentId)
}

export function fileAddressSession(address) {
  const match = /^dsh-resource:\/\/file\/session\/([^/]+)\//.exec(address)
  if (!match) return
  try { return decodeURIComponent(match[1]) } catch { return }
}

export function isHtmlPath(filePath) {
  return typeof filePath === 'string' && /\.html?$/i.test(filePath.trim())
}

export function isRemoteSessionId(sessionId) {
  return typeof sessionId === 'string' && (sessionId.includes('__') || sessionId.startsWith('rh1.'))
}

export function installFileTabMenu(ctx) {
  const notice = createSnapshotStore(null), lifetime = new AbortController()
  ctx.effect(() => () => { lifetime.abort(); notice.set(null) })
  ctx.effect(() => ctx.locale.register(NS, {
    zh: {
      reveal: '打开所在文件夹',
      open: '用默认方式打开',
      openBrowser: '外部浏览器打开',
      openRemote: '下载并用本机应用打开',
      revealRemote: '下载并在文件夹显示',
      failed: '文件打开失败',
    },
    en: {
      reveal: 'Open containing folder',
      open: 'Open with default application',
      openBrowser: 'Open in external browser',
      openRemote: 'Open remote copy locally',
      revealRemote: 'Reveal remote copy',
      failed: 'Could not open file',
    },
  }))
  const t = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : key => key
  const postFileAction = async (sessionId, path, action) => {
    const response = await fetch('/api/remote-hosts/file-preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, path, action }),
      signal: lifetime.signal,
    })
    if (!response.ok) throw new Error('File open failed')
    const data = await response.json()
    if (!data?.opened) throw new Error('File open failed')
    return data
  }
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'file-tab-open-error', locale: NS }, ({ t: slotT }) => {
    const value = useSyncExternalStore(notice.subscribe, notice.getSnapshot)
    return value ? createElement(Toast, { key: value, text: slotT('failed'), onDone: () => notice.set(null) }) : null
  }))
  function FileItem({ tab, dismiss, t: itemT, action, sessionId }) {
    const source = ctx.get('resources').source(tab.contentId)
    const resource = useSyncExternalStore(source.subscribe, source.getSnapshot)
    return createElement(MenuItemButton, { disabled: resource.status !== 'live',
      icon: createElement(action === 'reveal' ? IconFolderOpenOutlineRegular : IconRightUpOutlineRegular), onSelect() {
        dismiss()
        void postFileAction(sessionId, resource.value.absolutePath, action)
          .catch(() => { if (!lifetime.signal.aborted) notice.set(Date.now()) })
      } }, itemT(action))
  }
  ctx.slots.inject('sidebar.right.tab.menu.item', () => {
    const stops = ['reveal', 'open'].map((action, index) => ctx.slots.register({
      name: 'sidebar.right.tab.menu.item', id: 'remote-file-' + action, order: 100 + index, locale: NS,
    }, props => {
      const sessionId = fileTabSession(props.tab)
      return sessionId ? createElement(FileItem, { ...props, action, sessionId }) : null
    }))
    return () => { for (const stop of stops) stop() }
  })
  if (typeof ctx.inject === 'function') {
    ctx.inject(['contextMenus'], menuCtx => {
      const contextMenus = typeof menuCtx.get === 'function' ? menuCtx.get('contextMenus') : menuCtx.contextMenus
      if (typeof contextMenus?.register !== 'function') return
      const iconStops = [
        ['remote-hosts.browser', IconGlobeOutlineRegular],
        ['remote-hosts.open', IconRightUpOutlineRegular],
        ['remote-hosts.reveal', IconFolderOpenOutlineRegular],
      ].map(([key, Icon]) => ctx.slots.register({ name: 'contextMenu.icon', key }, () => createElement(Icon, { size: 14 })))
      const stopMenu = contextMenus.register({
        id: 'remote-hosts.file-actions',
        target: 'file',
        order: 95,
        observe: () => [ctx.locale],
        resolve: ({ sessionId, path }) => {
          if (typeof sessionId !== 'string' || !sessionId || typeof path !== 'string' || !path) return []
          const items = []
          if (isHtmlPath(path)) {
            items.push({
              id: 'openInDefaultBrowser',
              icon: { key: 'remote-hosts.browser' },
              label: t('openBrowser'),
              run: async () => {
                try {
                  const data = await postFileAction(sessionId, path, 'open-browser')
                  if (typeof data.browserUrl !== 'string' || !data.browserUrl) throw new Error('Missing browserUrl')
                  window.open(data.browserUrl, '_blank', 'noopener,noreferrer')
                } catch {
                  if (!lifetime.signal.aborted) notice.set(Date.now())
                }
              },
            })
          }
          if (isRemoteSessionId(sessionId)) {
            items.push(
              {
                id: 'openRemoteLocally',
                icon: { key: 'remote-hosts.open' },
                label: t('openRemote'),
                run: async () => {
                  try { await postFileAction(sessionId, path, 'open') }
                  catch { if (!lifetime.signal.aborted) notice.set(Date.now()) }
                },
              },
              {
                id: 'revealRemoteLocally',
                icon: { key: 'remote-hosts.reveal' },
                label: t('revealRemote'),
                run: async () => {
                  try { await postFileAction(sessionId, path, 'reveal') }
                  catch { if (!lifetime.signal.aborted) notice.set(Date.now()) }
                },
              },
            )
          }
          return items
        },
      })
      return () => {
        try { stopMenu?.() } catch {}
        for (const stop of iconStops) { try { stop?.() } catch {} }
      }
    })
  }
}
