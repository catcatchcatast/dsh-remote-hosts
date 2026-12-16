// Public change history: docs/PUBLIC-CHANGES.md
import { installWorkspaceAdd } from './workspace-add.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { installChatFileImages } from './chat-file-images.js'
import { installMediaPreview } from './media-preview.js'
import { installHtmlPreview } from './html-preview.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { installFileTabMenu } from './file-tab-menu.js'
import { installChatFileLinks } from './chat-file-links.js'
import { installExcelFormatCompat } from './excel-format-compat.js'
import { installSidebarPerfCompat } from './sidebar-perf-compat.js'
import { installDesktopReloadShortcut } from './desktop-reload-shortcut.js'
import { installStreamStallRecovery } from './stream-stall-recovery.js'
// Public change history: docs/PUBLIC-CHANGES.md
// 官方原生工作区仍负责列表、状态和菜单；输入框上下键历史由官方 0.3.0 dsh-client-ui-conversation 原生提供。
import * as settings from '../../remote-hosts-settings-rc1/src/client/index.js'
// Public change history: docs/PUBLIC-CHANGES.md
import { installWorkspaceHostLabels } from './workspace-host-labels.js'
import { createWorkspaceHostLabels } from '../../runtime-interface/src/client/workspace-host-labels.js'

import { installWorkspacePathMenus } from '../../runtime-interface/src/client/workspace-path-menu.js'

export const inject = []
export function apply(ctx) {
  ctx.inject(['slots'], scope => installChatFileImages(scope))
  installExcelFormatCompat(ctx)
  installSidebarPerfCompat(ctx)
  installDesktopReloadShortcut(ctx)
  ctx.inject(['slots'], scope => installChatFileLinks(scope))
  ctx.inject(['slots', 'locale', 'resources'], scope => installFileTabMenu(scope))
  ctx.inject(['slots', 'documentPreviews'], scope => installMediaPreview(scope))
  ctx.inject(['slots', 'documentPreviews', 'configForms'], scope => installHtmlPreview(scope))
  ctx.inject(['remote'], scope => {
    const bridge = globalThis.__DSH_BROWSER_HOST_HUB__
    const streams = scope.get('remote').streams
    if (!bridge) return
    const open = (endpoint, payload, signal) => { streams.start(); return streams.open(endpoint, payload, signal) }
    scope.effect(() => {
      bridge.openLocalAccountStream = open
      return () => { if (bridge.openLocalAccountStream === open) delete bridge.openLocalAccountStream }
    }, 'remote-hosts: official local account streams')
  })
  ctx.inject(['slots', 'locale'], scope => { installWorkspaceAdd(scope) })
  ctx.inject(['locale', 'sessions', 'workspaces'], scope => { installWorkspacePathMenus(scope) })
  const labels = createWorkspaceHostLabels(globalThis.__DSH_BROWSER_HOST_HUB__?.getHosts?.() ?? [])
  ctx.provide('remoteWorkspaceHostLabels', labels)
  ctx.inject(['workspaces', 'sessions'], scope => { scope.effect(() => labels.watchInventory(scope.get('workspaces').list, { sessions: scope.get('sessions').list }), 'remote-hosts: visible workspace Host inventory') })
  ctx.inject(settings.inject, scope => { scope.plugin(settings) })
  // CHG-20261125-095408-sidebar-hit-3a74d1f6：使用官方会话目录快照。
  ctx.inject(['slots', 'locale', 'sessions', 'workspaces'], scope => { installWorkspaceHostLabels(scope, labels) })
  // CHG-20261201-190300-stream-stall-recovery-8a3f91c2：零热路径开销的流停滞自愈与运行态兜底。
  ctx.inject(['sessions'], scope => { installStreamStallRecovery(scope) })
}
