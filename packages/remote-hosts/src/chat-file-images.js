// Public change history: docs/PUBLIC-CHANGES.md
import { createElement, useMemo } from 'react'
import { MarkdownDelegateProvider, useMarkdownDelegate } from '@deepseek-ai/dsh-client-ui-primitives'
import { hasRemoteIdentity } from '../../runtime-interface/src/client/workspace-host-labels.js'
import { fileAddressSession } from './file-tab-menu.js'

function forSession(images) {
  const sessionId = fileAddressSession(images?.resourceAddress?.('.'))
  if (!hasRemoteIdentity(sessionId)) return images
  return { ...images, resolve(path) {
    const src = images.resolve(path)
    if (!src) return src
    const url = new URL(src, document.baseURI)
    if (url.pathname !== '/api/file' || !url.searchParams.has('path')) return src
    url.pathname = '/api/remote-hosts/file-preview'
    url.searchParams.set('sessionId', sessionId)
    return url.href
  } }
}

export function installChatFileImages(ctx) {
  ctx.slots.inject('conversation.chat.node', () => {
    const entry = ctx.slots.entries('conversation.chat.flow').find(item => item.children?.['conversation.chat.node'])
    if (!entry?.component) return
    const OfficialFlow = entry.component
    function ChatFileImages(props) {
      const delegate = useMarkdownDelegate()
      const images = useMemo(() => forSession(delegate.fileImages), [delegate.fileImages])
      const flow = createElement(OfficialFlow, props)
      return images === delegate.fileImages ? flow :
        createElement(MarkdownDelegateProvider, { ...delegate, fileImages: images }, flow)
    }
    entry.component = ChatFileImages
    return () => { if (entry.component === ChatFileImages) entry.component = OfficialFlow }
  })
}
