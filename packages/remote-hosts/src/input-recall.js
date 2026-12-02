// Public change history: docs/PUBLIC-CHANGES.md
import { createElement, useLayoutEffect, useRef } from 'react'
import { DraftRecall, extractHistory, hasActiveTriggerToken, upAtLogicalEdge, downAtLogicalEdge } from './third_party/composer-history/recall.ts'

const bindings = new WeakMap()
const historyCache = new WeakMap()
const options = { recallWithDraft: 'save', restoreOnEscape: true, edgeMode: 'logical', enableCtrlAlias: false, restoreCaret: false }

/** 只投影已发布的当前Chat人类消息，按 nodes 引用缓存，避免每次按键全量排序。 */
function historyOf(chat) {
  const nodesMap = chat?.nodes
  if (!nodesMap?.values) return []
  const cached = historyCache.get(nodesMap)
  if (cached !== undefined) return cached
  const nodes = []
  for (const node of nodesMap.values()) {
    if ((node.kind === 'user' || node.kind === 'steering') && node.data?.source?.kind === 'user') nodes.push(node)
  }
  nodes.sort((a, b) => a.data.seq - b.data.seq)
  const result = extractHistory(nodes.map(node => ({ kind: 'user', texts: node.data.content.filter(block => block.type === 'text' && typeof block.text === 'string').map(block => block.text) })))
  historyCache.set(nodesMap, result)
  return result
}

/** 只读原输入的纯文字逻辑位置；Range不是浏览器Selection，生产不写光标。 */
function caretOf(editor, draft) {
  if (draft === '') return { caret: 0, hasSelection: false }
  const selection = editor.ownerDocument.getSelection()
  if (!selection || !editor.contains(selection.anchorNode) || !editor.contains(selection.focusNode)) return { caret: 0, hasSelection: true }
  const range = editor.ownerDocument.createRange()
  range.selectNodeContents(editor)
  range.setEnd(selection.anchorNode, selection.anchorOffset)
  const text = node => {
    if (node.nodeType === 3) return node.data
    if (node.nodeName === 'BR') return '\n'
    // 原编辑器空段落中的单个br是占位；段落间换行由外层join统一计算。
    if (node.nodeName === 'P' && node.childNodes.length === 1 && node.firstChild.nodeName === 'BR') return ''
    return [...node.childNodes].map(text).join('')
  }
  const prefix = [...range.cloneContents().childNodes].map(text).join('\n')
  return { caret: Math.min(prefix.length, draft.length), hasSelection: !selection.isCollapsed }
}

/** 一个原输入卡片只保一个绑定；旧disposer不得撤掉后来的所有者。 */
export function bindInputRecall(card, read) {
  bindings.get(card)?.()
  const recall = new DraftRecall(options)
  let active = true, scope, actions, composing = false, compositionUntil = 0, lastWrite
  const reset = () => { recall.reset(); lastWrite = undefined }
  const input = () => { reset() }
  const start = () => { composing = true }
  const end = () => { composing = false; compositionUntil = Date.now() + 10 }
  const keydown = event => {
    if (!active || event.defaultPrevented || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown' && event.key !== 'Escape')) return
    const editor = event.target?.closest?.('[data-composer-input][contenteditable="true"]')
    if (!editor || !card.contains(editor) || event.target.closest('[data-composer-overlay]')) return
    const frame = read()
    if (!frame?.input || !frame.actions || frame.sessionId === undefined) return
    if (scope !== frame.sessionId || actions !== frame.actions) { reset(); scope = frame.sessionId; actions = frame.actions }
    const state = frame.input
    if (state.attachmentIds.length || state.occurrences.length || state.phase !== 'plain') { reset(); return }
    const pending = lastWrite && state.draft === lastWrite.before && state.draftRev === lastWrite.rev
    const draft = pending ? lastWrite.text : state.draft
    recall.noteDraftChange(draft)
    if (lastWrite && !pending && state.draft !== lastWrite.text) lastWrite = undefined
    const isComposing = composing || Date.now() < compositionUntil || event.isComposing || event.keyCode === 229 || editor.hasAttribute('data-composer-composing')
    if (isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
    const { caret, hasSelection } = caretOf(editor, draft)
    if (hasSelection) return
    const key = event.key === 'ArrowUp' ? 'up' : event.key === 'ArrowDown' ? 'down' : 'escape'
    const upEdge = upAtLogicalEdge(draft, caret)
    const downEdge = downAtLogicalEdge(draft, caret)
    const menuOpen = hasActiveTriggerToken(draft, caret)
    if (menuOpen) return
    if (key === 'up' && !upEdge) return
    if (key === 'down' && !downEdge) return
    const effect = recall[key]({
      key, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey,
      isComposing, hasSelection, phase: state.phase, menuOpen,
      draft, caret, history: historyOf(frame.chat),
      upEdge, downEdge,
    })
    if (effect.kind === 'pass') return
    event.preventDefault()
    if (effect.kind === 'fill' || effect.kind === 'restore') {
      lastWrite = { before: state.draft, rev: state.draftRev, text: effect.text }
      frame.actions.setDraft(effect.text)
    }
  }
  card.addEventListener('keydown', keydown)
  card.addEventListener('input', input)
  card.addEventListener('compositionstart', start)
  card.addEventListener('compositionend', end)
  const stop = () => {
    if (!active) return
    active = false
    card.removeEventListener('keydown', keydown)
    card.removeEventListener('input', input)
    card.removeEventListener('compositionstart', start)
    card.removeEventListener('compositionend', end)
    reset()
    if (bindings.get(card) === stop) bindings.delete(card)
  }
  bindings.set(card, stop)
  return stop
}

/** 隐藏锚点只按需读取最新快照；流式输出与打字期间零 React 重渲染。 */
export function InputRecall({ sessionId, useSession, useConversation, useInput, inputActions }) {
  const marker = useRef(null)
  const inputRef = useRef(null)
  const chatRef = useRef(null)
  const removed = useSession(state => state.removed)
  useInput(state => { inputRef.current = state; return 0 })
  useConversation(state => { chatRef.current = state.views.get('chat'); return 0 })
  const metaRef = useRef({ sessionId, actions: inputActions })
  metaRef.current = { sessionId, actions: inputActions }
  useLayoutEffect(() => {
    const card = marker.current?.closest('[data-composer-card]')
    if (!card || removed) return
    return bindInputRecall(card, () => ({
      sessionId: metaRef.current.sessionId,
      actions: metaRef.current.actions,
      input: inputRef.current,
      chat: chatRef.current,
    }))
  }, [sessionId, inputActions, removed])
  return createElement('span', { hidden: true, ref: marker, 'data-dsh-input-recall': '' })
}

export function installInputRecall(ctx) {
  return ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
    name: 'conversation.input.overlay', id: 'dsh-remote-hosts.input-recall',
  }, InputRecall))
}
