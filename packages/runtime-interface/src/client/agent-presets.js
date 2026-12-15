// Public change history: docs/PUBLIC-CHANGES.md
import { sessionModelHost } from './model-catalog.js'

// 兼容父预设保留当前选择或该主机默认项；内部预设仅在已选时展示名称。
const STANDARD_MODES = ['standard-depth-1', 'standard-progress']
const CHILD_MODES = new Set(STANDARD_MODES.flatMap(id => [`${id}-routed-child`, `${id}-sol-implement`]))
export function presetChoices(rows, current, preferred) {
  const parents = rows.filter(row => STANDARD_MODES.includes(row.id) && !row.broken)
  if (!parents.length) return rows
  const standard = parents.find(row => row.id === current)
    ?? parents.find(row => row.id === preferred) ?? parents.find(row => row.isDefault) ?? parents[0]
  return rows.filter(row => row.id === current || (!CHILD_MODES.has(row.id)
    && row.id !== 'standard-original' && !(row.id === 'standard' && row.name)
    && (!STANDARD_MODES.includes(row.id) || row === standard)))
}
export function presetMenuStore(store, defaultId) {
  let previous, previousDefault, projected
  return {
    subscribe: listener => store.subscribe(listener),
    getSnapshot() {
      const state = store.getSnapshot(), preferred = defaultId()
      if (state === previous && preferred === previousDefault) return projected
      previous = state; previousDefault = preferred
      projected = { ...state, options: presetChoices(state.options, state.current, preferred) }
      return projected
    },
  }
}

const HERO = 'conversation.hero.agentPreset'
const COMPOSER_LEFT = 'conversation.input.left'
const COMPOSER_PRESET_ID = 'agent-preset'
const refusal = code => ({ ok: false, error: { code, message: 'Agent preset choices changed; choose again', details: {} } })

/** Adapt public registered chip faces, preserving the official controller and renderer.
 * The synchronous face scope captures its RPC before await; it is never held across await.
 * Automatic official stage application also goes through the selection guard. */
export function bindAgentPresetTargets({ slots, sessions, rpc, bridge, on, onRemote }) {
  if (!bridge) return () => {}
  if (typeof slots?.entries !== 'function' || typeof slots?.register !== 'function' || typeof slots?.subscribe !== 'function' || typeof rpc?.call !== 'function') throw Error('AGENT_PRESET_INTERFACE_INCOMPATIBLE')
  const original = rpc.call, descriptor = Object.getOwnPropertyDescriptor(rpc, 'call')
  const seats = new Map(), stops = [], shadows = new Map()
  let active = true, scoped, origin, installing = false, epoch = 0
  const target = seat => seat.sessionId === undefined ? bridge.getSelectedHost() ?? 'local' : sessionModelHost(seat.sessionId)
  const current = seat => !seat.disposed && (seat.sessionId === undefined || (sessions.binding(seat.sessionId) === seat.binding && (sessions.list.getSnapshot().byId[seat.sessionId]?.retainedBy?.mainView ?? 0) > 0))
  const stamp = seat => `${epoch}:${seat.generation}:${target(seat)}:${seat.sessionId ?? ''}:${current(seat)}`
  const inScope = (seat, fn) => { const before = scoped; try { scoped = seat; return fn() } finally { scoped = before } }
  const readTarget = (hostId, signal) => original.call(rpc, '/api', 'agentPresets/list', { args: {}, __hostId: hostId }, signal)
  const refresh = seat => { if (active && seat) seat.face.load().catch(() => {}) }
  const validResponse = response => response?.ok === true && Array.isArray(response.value?.presets)

  const call = function(channel, method, payload, signal) {
    if (!active || channel !== '/api') return original.call(this, channel, method, payload, signal)
    const seat = scoped ?? (method === 'agentPresets/select' ? seats.get(payload?.args?.agentId) : undefined)
    if (method === 'agentPresets/list' && seat) {
      const hostId = target(seat), ticket = stamp(seat)
      return Promise.resolve(readTarget(hostId, signal)).then(response => {
        if (!active || ticket !== stamp(seat)) return refusal('agent-preset/target-changed')
        if (validResponse(response)) seat.roster = response.value.presets
        return response
      })
    }
    if (method === 'agentPresets/list') {
      return Promise.resolve(original.call(this, channel, method, payload, signal)).then(response =>
        validResponse(response) ? { ...response, value: { ...response.value, presets: presetChoices(response.value.presets) } } : response)
    }
    if (method !== 'agentPresets/select') return original.call(this, channel, method, payload, signal)
    const hostId = sessionModelHost(payload?.args?.agentId), id = payload?.args?.agentPreset
    const staged = origin; origin = undefined
    return (async () => {
      if ((seat && (target(seat) !== hostId || !current(seat))) || (staged?.id === id && staged.hostId !== hostId)) {
        refresh(seat); return refusal('agent-preset/target-changed')
      }
      // The authoritative official select keeps first-turn locking and commits once.
      const result = await original.call(rpc, channel, method, { ...payload, __hostId: hostId }, signal)
      if (result?.ok === false && ['agent-preset/not-found', 'agent-preset/invalid'].includes(result.error?.code)) refresh(seat)
      return result
    })()
  }
  Object.defineProperty(rpc, 'call', { configurable: true, writable: true, value: call })

  const wrap = (entry, sessionId) => {
    const official = entry.inject(sessionId), store = official?.hooks?.agentPresetSeat
    if (!store || typeof official.load !== 'function' || typeof official.select !== 'function') throw Error('AGENT_PRESET_FACE_INCOMPATIBLE')
    const existing = seats.get(sessionId)
    if (existing?.store === store) {
      return existing.face === official ? existing.face : {
        ...official,
        hooks: { ...official.hooks, agentPresetSeat: existing.face.hooks.agentPresetSeat },
        load: existing.face.load,
        select: existing.face.select,
      }
    }
    const seat = { sessionId, store, roster: [], selecting: false, loaded: false, generation: 0,
      binding: sessionId === undefined ? undefined : sessions.binding(sessionId) }
    const menuStore = presetMenuStore(store, () => seat.roster.find(row => row.isDefault)?.id)
    const face = { ...official,
      hooks: { ...official.hooks, agentPresetSeat: menuStore },
      async load() {
        if (!active) return
        seat.loaded = true
        const ticket = stamp(seat)
        await inScope(seat, () => official.load())
        if (!active || ticket !== stamp(seat)) return
        // A staged choice belongs to its original Host; do not display it as the
        // effective default of another Host while waiting for a new draft.
        if (origin && origin.hostId !== target(seat) && store.getSnapshot().current === origin.id) {
          store.set({ ...store.getSnapshot(), current: seat.roster.find(row => row.isDefault)?.id ?? '' })
        }
      },
      async select(id) {
        if (!active || seat.selecting || store.getSnapshot().busy) return
        seat.selecting = true
        const hostId = target(seat)
        try {
          if (!current(seat)) return refusal('agent-preset/target-changed').error.message
          origin = { hostId, id }
          const result = await inScope(seat, () => official.select(id))
          if (sessionId !== undefined && origin?.hostId === hostId && origin.id === id) origin = undefined
          return result
        } finally { seat.selecting = false }
      },
    }
    seat.face = face; seats.set(sessionId, seat)
    if (sessionId !== undefined) sessions.binding(sessionId)?.ctx?.effect?.(() => () => {
      seat.disposed = true; seat.generation++
      if (seats.get(sessionId) === seat) seats.delete(sessionId)
    }, 'runtime-interface: preset binding lifetime')
    return face
  }
  const slotTargets = [
    { key: HERO, name: HERO, match: item => (item.options.priority ?? 0) === 0 && typeof item.inject === 'function', registerOptions: entry => ({ name: HERO, priority: -1, locale: entry.locale }) },
    { key: `${COMPOSER_LEFT}:${COMPOSER_PRESET_ID}`, name: COMPOSER_LEFT, match: item => item.options?.id === COMPOSER_PRESET_ID && (item.options.priority ?? 0) === 0 && typeof item.inject === 'function', registerOptions: entry => ({ name: COMPOSER_LEFT, id: COMPOSER_PRESET_ID, priority: -1, locale: entry.locale }) },
  ]
  const installSlot = slotTarget => {
    if (!active || installing) return
    const currentShadow = shadows.get(slotTarget.key)
    const entry = slots.entries(slotTarget.name).find(item => item !== currentShadow?.entry && slotTarget.match(item))
    if (entry === currentShadow?.owner) return
    installing = true
    try {
      // Slot replacement ends every old face, even while its Session is retained.
      for (const seat of seats.values()) { seat.disposed = true; seat.generation++ }
      currentShadow?.dispose(); shadows.delete(slotTarget.key); seats.clear()
      if (entry) {
        const before = new Set(typeof slots.entriesOfSlot === 'function' ? slots.entriesOfSlot(slotTarget.name) : slots.entries(slotTarget.name))
        const dispose = slots.register({ ...slotTarget.registerOptions(entry), inject: sessionId => wrap(entry, sessionId) }, entry.component)
        const after = typeof slots.entriesOfSlot === 'function' ? slots.entriesOfSlot(slotTarget.name) : slots.entries(slotTarget.name)
        const created = after.find(item => !before.has(item)) ?? after[0]
        shadows.set(slotTarget.key, { dispose, entry: created, owner: entry })
      }
    } finally { installing = false }
  }
  for (const slotTarget of slotTargets) {
    stops.push(slots.subscribe(slotTarget.name, () => installSlot(slotTarget)))
  }
  stops.push(bridge.onSelectedHost(() => {
    // Existing official loadGeneration invalidates older asynchronous replies.
    for (const seat of seats.values()) if (seat.sessionId === undefined) {
      seat.generation++; if (seat.loaded) refresh(seat)
    }
  }))
  // Official settings/reset refreshes call their controllers directly. Run the
  // public face refresh after that synchronous fanout, regardless of hook order,
  // so the official loadGeneration makes its unbound page reads obsolete.
  const refreshAfterOfficial = () => queueMicrotask(() => {
    if (active) for (const seat of seats.values()) if (seat.loaded) refresh(seat)
  })
  if (typeof on === 'function') stops.push(on('connection/reset', () => {
    epoch++; refreshAfterOfficial()
  }))
  if (typeof onRemote === 'function') stops.push(onRemote('settings/document-updated', namespace => {
    if (namespace === 'agent-preset-registry') refreshAfterOfficial()
  }))
  for (const slotTarget of slotTargets) installSlot(slotTarget)
  return () => {
    if (!active) return
    active = false; epoch++
    for (const stop of stops) stop?.()
    for (const item of shadows.values()) item.dispose()
    shadows.clear(); seats.clear(); origin = undefined
    if (rpc.call === call) {
      if (descriptor) Object.defineProperty(rpc, 'call', descriptor)
      else delete rpc.call
    }
  }
}
