// Public change history: docs/PUBLIC-CHANGES.md
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionModelHost } from './model-catalog.js'

const NS = 'remote-hosts.workspace-path-menu'
const DICTIONARIES = {
  zh: { copy: '复制工作区路径', copied: '已复制工作区路径', copyFailed: '工作区路径复制失败' },
  en: { copy: 'Copy workspace path', copied: 'Workspace path copied', copyFailed: 'Could not copy workspace path' },
}

function validPath(path) {
  return typeof path === 'string' && path.trim().length > 0 && !path.includes('\0') && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)
}

/** ID和路径来自本条权威列表；保留POSIX/Windows原字符串，不引用当前选中会话。 */
export function createWorkspacePathActions({ sessions, workspaces }) {
  function resolve(kind, id) {
    const row = kind === 'workspace'
      ? workspaces.list.getSnapshot()?.items?.find(item => item.workspaceId === id)
      : sessions.list.getSnapshot()?.byId?.[id]
    if (!row || (kind === 'session' && row.id !== id)) return
    const path = kind === 'workspace' ? row.path : row.cwd
    if (!validPath(path)) return
    let host
    try { host = sessionModelHost(id) } catch { return }
    return { path, host }
  }
  return {
    resolve,
    async copy(kind, id, fallbackPath) {
      const path = resolve(kind, id)?.path ?? (validPath(fallbackPath) ? fallbackPath : undefined)
      if (!path) throw new Error('WORKSPACE_PATH_UNAVAILABLE')
      if (!await writeClipboard(path)) throw new Error('WORKSPACE_PATH_COPY_FAILED')
      return path
    },
  }
}

/**
 * 0.3.0-rc.2+: 官方 dsh-client-ui-open-in-app 已原生覆盖工作区/会话的“在应用中打开/显示文件夹”，
 * 此处仅通过官方 ctx.contextMenus 补齐“复制工作区路径”（本机与远端均支持）。
 */
export function installWorkspacePathMenus(ctx) {
  const sessions = ctx.get('sessions')
  const workspaces = ctx.get('workspaces')
  const actions = createWorkspacePathActions({ sessions, workspaces })
  ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'workspace path menu: locale')
  ctx.inject(['contextMenus'], scope => {
    const contextMenus = scope.get('contextMenus')
    const t = ctx.locale.bind(NS)
    const runCopy = async (kind, id, fallbackPath) => {
      try {
        await actions.copy(kind, id, fallbackPath)
        contextMenus.notify(t('copied'), true)
      } catch {
        contextMenus.notify(t('copyFailed'), false)
      }
    }
    scope.effect(() => contextMenus.register({
      id: 'remote-hosts.workspace-path',
      target: 'workspace',
      order: 250,
      observe: () => [workspaces.list, ctx.locale],
      resolve: ({ workspaceId, path }) => {
        const resolved = actions.resolve('workspace', workspaceId)?.path ?? (validPath(path) ? path : undefined)
        if (!resolved) return []
        return [{
          id: 'copy-path',
          label: t('copy'),
          icon: { key: 'workspace.copy' },
          run: () => runCopy('workspace', workspaceId, resolved),
        }]
      },
    }), 'workspace path menu: workspace context menu')
    scope.effect(() => contextMenus.register({
      id: 'remote-hosts.session-path',
      target: 'session',
      order: 460,
      observe: () => [sessions.list, ctx.locale],
      resolve: ({ sessionId }) => {
        if (!actions.resolve('session', sessionId)) return []
        return [{
          id: 'copy-path',
          label: t('copy'),
          icon: { key: 'workspace.copy' },
          run: () => runCopy('session', sessionId),
        }]
      },
    }), 'workspace path menu: session context menu')
  })
}
