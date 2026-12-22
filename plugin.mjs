import * as sdk from '@hermes/plugin-sdk'
import { createElement as h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

// Off while runId is empty. With a runId it opens the panel on the focused chat, runs the window
// checks once, and keeps adding a snapshot of the panes to REPORT_FILE every 5 s.
const SELFTEST = { runId: '', opens: 10, soakSeconds: 0 }

// Inline logic here

const WINDOW_KEY = 'herd-panel.window'
const CLAIM_KEY = 'herd-panel.claim'
const OPEN_KEY = 'herd-panel.open'
const REPORT_FILE = 'phase-1-selftest.txt'
const SNAPSHOT_MS = 5_000
const SNAPSHOT_CAP = 720
const CHAT_CAP = 40
const BUSY_LIMIT_MS = CALL_TIMEOUT_MS + 1_000
const pathNow = () => window.location.hash.slice(1).split('?')[0] || '/'
const id = () => sdk.randomUuid?.() ?? crypto.randomUUID()
const now = () => performance.now()

function windowValue(key, value) {
  try {
    if (value !== undefined) window.sessionStorage.setItem(key, value)
    return window.sessionStorage.getItem(key)
  } catch {
    return null
  }
}

function windowJson(key) {
  try {
    return JSON.parse(windowValue(key))
  } catch {
    return null
  }
}

function errorText(error) {
  const seen = new WeakSet()
  return JSON.stringify(error, (_key, value) => {
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    if (!(value instanceof Error)) return value
    return Object.fromEntries(
      [...new Set(['name', 'message', ...Object.getOwnPropertyNames(value)])].map(key => [key, value[key]])
    )
  }, 2) ?? String(error)
}

// -- look -----------------------------------------------------------------------

const Button = sdk.Button ?? 'button'
const DOT = { queued: 'muted', running: 'good', completed: 'good', failed: 'bad', interrupted: 'warn', unknown: 'warn' }
const WARNING = 'var(--ui-status-warning, var(--ui-yellow))'
// --ui-bg-editor stays opaque when the window is glass, so text never sits on the wallpaper.
const SURFACE = { background: 'var(--ui-bg-editor)', color: 'var(--ui-text-primary)',
  border: '1px solid var(--ui-stroke-secondary)', borderRadius: '6px' }
const ELLIPSIS = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const PROSE = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0, fontSize: '0.75rem', lineHeight: 1.45 }
const LIVE_TEXT = { ...PROSE, fontFamily: 'var(--dt-font-mono)', fontSize: '0.6875rem' }

function Mark({ status, moving }) {
  if (moving && sdk.GlyphSpinner) return h(sdk.GlyphSpinner, { ariaLabel: 'Running', spinner: 'braille' })
  const tone = status === 'running' && !moving ? 'muted' : DOT[status]
  return sdk.StatusDot ? h(sdk.StatusDot, { tone }) : null
}

/** Follows the end of the text. Scrolling up holds the text still until he returns to the end. */
function LiveText({ text }) {
  const box = useRef(null)
  const [held, setHeld] = useState(null)
  useLayoutEffect(() => {
    if (held === null && box.current) box.current.scrollTop = box.current.scrollHeight
  })
  function onScroll() {
    const element = box.current
    if (!element) return
    const atEnd = element.scrollHeight - element.scrollTop - element.clientHeight < 24
    if (atEnd && held !== null) setHeld(null)
    if (!atEnd && held === null) setHeld(text)
  }
  return h('div', { style: { position: 'relative', flex: 1, minHeight: 0 } },
    h('div', { ref: box, onScroll, tabIndex: 0, 'aria-label': 'Live text',
      style: { position: 'absolute', inset: 0, overflow: 'auto', padding: '0.5rem 0.625rem' } },
    h('pre', { style: LIVE_TEXT }, held ?? text)),
    held === null ? null : h('div', { style: { position: 'absolute', right: '0.75rem', bottom: '0.5rem', ...SURFACE } },
      h(Button, { type: 'button', variant: 'secondary', size: 'xs', onClick: () => setHeld(null) }, 'Jump to latest')))
}

function Facts({ record, view, nested }) {
  const facts = [view.elapsed, view.model, nested ? '+' + nested + ' nested running' : null].filter(Boolean).join(' · ')
  const bad = record.status === 'failed' ? 'var(--ui-red)' : view.uncertain || DOT[record.status] === 'warn' ? WARNING : undefined
  return h('div', { title: facts, style: { ...ELLIPSIS, fontSize: '0.6875rem', color: 'var(--ui-text-secondary)' } },
    h('span', { style: { color: bad } }, view.label), facts ? ' · ' + facts : null)
}

function Goal({ children }) {
  return h('div', { title: children, style: { fontSize: '0.8125rem', fontWeight: 600, lineHeight: 1.3, overflow: 'hidden',
    overflowWrap: 'anywhere', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' } }, children)
}

function Pane({ record, at, linked, nested, onDismiss }) {
  const view = paneView(record, at, linked)
  const live = isLive(record)
  const line = [view.quiet, view.note].filter(Boolean).join(' · ')
  return h('section', { 'aria-label': view.goal,
    style: { ...SURFACE, display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' } },
  h('header', { style: { display: 'flex', gap: '0.5rem', padding: '0.5rem 0.625rem', borderBottom: '1px solid var(--ui-stroke-tertiary)' } },
    h('div', { style: { width: '0.875rem', flexShrink: 0, textAlign: 'center' } }, h(Mark, { status: record.status, moving: view.moving })),
    h('div', { style: { flex: 1, minWidth: 0 } },
      h(Goal, null, view.goal),
      h(Facts, { record, view, nested }),
      live && view.tool ? h('div', { title: view.tool,
        style: { ...ELLIPSIS, fontSize: '0.6875rem', color: 'var(--ui-text-secondary)' } }, 'Last tool: ' + view.tool) : null,
      line ? h('div', { style: { ...ELLIPSIS, fontSize: '0.6875rem', color: view.quiet ? WARNING : 'var(--ui-text-tertiary)' } }, line) : null),
    // Phase 2 puts Steer and Stop here.
    h('div', { style: { flexShrink: 0 } }, live || record.status === 'completed' ? null
      : h(Button, { type: 'button', variant: 'ghost', size: 'xs', onClick: onDismiss }, 'Dismiss'))),
  live ? h(LiveText, { key: 'live', text: view.body })
    : h('div', { key: 'result', tabIndex: 0, 'aria-label': 'Result', style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '0.5rem 0.625rem' } },
      h('div', { style: PROSE }, view.body)))
}

function Strip({ chips, at, openId, setOpenId }) {
  const open = chips.find(record => record.id === openId)
  const view = open && paneView(open, at, true)
  return h('footer', { style: { ...SURFACE, flexShrink: 0, maxHeight: '45%', display: 'flex', flexDirection: 'column', overflow: 'hidden' } },
    open ? h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, borderBottom: '1px solid var(--ui-stroke-tertiary)' } },
      h('div', { style: { display: 'flex', gap: '0.5rem', padding: '0.5rem 0.625rem 0' } },
        h('div', { style: { flex: 1, minWidth: 0 } }, h(Goal, null, view.goal), h(Facts, { record: open, view, nested: 0 })),
        h('div', { style: { flexShrink: 0 } },
          h(Button, { type: 'button', variant: 'ghost', size: 'xs', onClick: () => setOpenId(null) }, 'Close'))),
      h('div', { key: open.id, tabIndex: 0, 'aria-label': 'Result', style: { overflow: 'auto', padding: '0.5rem 0.625rem' } },
        h('div', { style: PROSE }, view.body))) : null,
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '0.375rem', padding: '0.375rem 0.5rem', overflow: 'auto', minHeight: '2rem', maxHeight: '5.5rem', flexShrink: 0 } },
      chips.map(record => {
        const chip = paneView(record, at, true)
        return h(Button, { key: record.id, type: 'button', variant: 'chip', size: 'xs', title: chip.label + ': ' + chip.goal,
          'aria-expanded': record.id === openId, onClick: () => setOpenId(record.id === openId ? null : record.id) },
        h(Mark, { status: record.status, moving: false }),
        h('span', { style: { ...ELLIPSIS, maxWidth: '14rem' } }, chip.goal),
        chip.elapsed ? h('span', { style: { color: 'var(--ui-text-secondary)' } }, chip.elapsed) : null)
      })))
}

function useWidth() {
  const box = useRef(null)
  const [width, setWidth] = useState(window.innerWidth)
  useEffect(() => {
    const measure = () => setWidth(box.current?.clientWidth || window.innerWidth)
    measure()
    window.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    if (box.current) observer?.observe(box.current)
    return () => {
      window.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [])
  return [box, width]
}

function Panel({ view, onDismiss }) {
  const { herd, link, problem, at } = view
  const [box, width] = useWidth()
  const [openId, setOpenId] = useState(null)
  const { panes, chips, nested } = layout(herd, at)
  const linked = link === 'live'
  const running = panes.filter(isLive).length
  const ended = panes.length + chips.length - running
  const dismissable = panes.filter(record => !isLive(record) && record.status !== 'completed' && !nested.has(record.id))
  const notice = panelNotice(link, herd, problem, at)
  const counts = running + ' running' + (ended ? ' · ' + ended + ' ended' : '')
  const empty = herd.listOkAt === null ? 'No subagents seen yet.' : 'No subagents are running in this chat.'

  return h('div', { ref: box, style: { height: '100%', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: '0.5rem', padding: '0.75rem' } },
    h('div', { style: { ...SURFACE, flexShrink: 0, display: 'flex', alignItems: 'center', gap: '0.75rem', minHeight: '1.75rem', padding: '0.25rem 0.625rem', fontSize: '0.75rem',
      // The window's own buttons float over this corner.
      paddingInlineEnd: 'max(0.625rem, var(--window-controls-right, 0px))' } },
      h('strong', null, 'Herd'),
      h('span', { style: { color: 'var(--ui-text-secondary)' } }, linked || link === 'waiting' ? counts : 'When last seen: ' + counts),
      h('span', { role: 'status', title: herd.listError ?? undefined, style: { flex: 1, minWidth: 0, color: WARNING } }, notice),
      dismissable.length > 1 ? h(Button, { type: 'button', variant: 'ghost', size: 'xs',
        onClick: () => dismissable.forEach(record => onDismiss(record.id)) }, 'Dismiss ' + dismissable.length + ' ended') : null),
    panes.length ? h('main', { style: { flex: 1, minHeight: 0, overflow: 'auto', display: 'grid', gap: '0.5rem',
      gridTemplateColumns: 'repeat(' + columnsFor(panes.length, width) + ', minmax(0, 1fr))', gridAutoRows: 'minmax(220px, 1fr)' } },
    panes.map(record => h(Pane, { key: record.id, record, at, linked, nested: nested.get(record.id) ?? 0,
      onDismiss: () => onDismiss(record.id) })))
      : h('main', { style: { flex: 1, display: 'grid', placeItems: 'center' } },
        h('div', { style: { ...SURFACE, padding: '0.5rem 0.75rem', fontSize: '0.8125rem' } }, empty)),
    chips.length ? h(Strip, { chips, at, openId, setOpenId }) : null)
}

// -- the Herd window --------------------------------------------------------------

function watchPage(ctx, bridge, relay, page) {
  const initialRoute = pathNow()
  const bornAt = performance.timeOrigin
  const loadedAt = now()
  const instance = id()
  const saved = windowJson(CLAIM_KEY)
  let marked = Boolean(saved) || initialRoute === LAUNCH || initialRoute === ROUTE
  let link
  let mounted = false
  let routeEntered = false
  let bounced = false
  let closePending = false
  let stray = false
  let contactAt = null
  let gone = false
  let herd = newHerd()
  let problem = null
  let view
  const listeners = new Set()
  const errors = new Set()
  const activeId = () => sdk.host.state.activeSessionId.get()

  function publish() {
    const time = Date.now()
    const state = linkState({ contactAt, gone }, time)
    view = { herd, problem, link: state, at: state === 'live' ? time : contactAt ?? time }
    listeners.forEach(listener => listener())
  }
  publish()

  function heard() {
    contactAt = Date.now()
    gone = false
  }

  // The heartbeat. The main window polls when it hears this, so its own timers may be slowed freely.
  function sendHello() {
    if (!link || !mounted || !routeEntered || pathNow() !== ROUTE || closePending) return
    relay.send(envelope(link, 'hello', {
      page, instance, route: pathNow(), initialRoute, bornAt, round: link.round,
      stray, errors: [...errors]
    }))
  }

  function navigate() {
    if (windowRole(window.location.search, window.location.protocol) !== 'watch') return
    if (pathNow() === '/' || pathNow() === LAUNCH) {
      // A new pathname, so the host judges it again now the page is registered.
      sdk.host.navigate(ROUTE)
    } else if (pathNow() === ROUTE && !routeEntered && !bounced && now() - loadedAt > 1500) {
      // The window itself reloaded on ROUTE, so the host judged ROUTE a chat before this plugin
      // loaded. Step away and back once to be judged again.
      bounced = true
      sdk.host.navigate(LAUNCH)
      ctx.setTimeout(navigate, 100)
    }
  }

  function noteError(error) {
    if (marked && errors.size < 20) errors.add(errorText(error).slice(0, 2000))
  }

  ctx.addEventListener(window, 'error', event => noteError(event.error ?? event.message))
  ctx.addEventListener(window, 'unhandledrejection', event => noteError(event.reason))
  ctx.addEventListener(window, 'hashchange', () => {
    if (link && routeEntered && pathNow() === '/' && !closePending) {
      errors.add('The host fell back to a fresh draft after Herd navigation.')
      navigate()
    }
  })
  ctx.onDispose(sdk.host.state.activeSessionId.subscribe(value => {
    if (value) stray = true
  }))
  ctx.addEventListener(window, 'pagehide', () => {
    if (link && closePending) relay.send(envelope(link, 'closed', { page }))
  })
  ctx.setInterval(() => {
    sendHello()
    publish()
  }, HEARTBEAT_MS)
  if (SELFTEST.runId) {
    ctx.setInterval(() => {
      if (link && mounted) relay.send(envelope(link, 'snapshot', { page, at: Date.now(), link: view.link, panes: snapshotPanes(herd, view.at) }))
    }, SNAPSHOT_MS)
  }

  if (relay) ctx.onDispose(relay.onMessage(message => {
    if (acceptsMessage(message, 'page') && message.type === 'offer') {
      const sameAttempt = link?.opener === message.opener && link.attempt === message.attempt
      if (!sameAttempt && !(!link && claimsOffer(saved, message))) {
        const claim = { role: 'watch', path: pathNow(), marked, bornAt, activeSessionId: activeId() }
        const openerStillHere = link && link.opener !== message.opener && linkState({ contactAt, gone }, Date.now()) === 'live'
        if (openerStillHere || closePending || message.openedAt < (link?.openedAt ?? 0) ||
            !pendingOpen(claim, message, Date.now())) return
      }
      const fresh = !sameAttempt || link.round !== message.round || gone
      if (!sameAttempt) {
        marked = true
        windowValue(CLAIM_KEY, JSON.stringify({ opener: message.opener, attempt: message.attempt }))
        if (!link || link.chat !== message.chat) herd = newHerd()
        problem = null
      }
      link = { opener: message.opener, attempt: message.attempt, openedAt: message.openedAt, round: message.round,
        chat: message.chat, page }
      heard()
      navigate()
      if (fresh) sendHello()
      publish()
      return
    }

    if (!mounted || !acceptsMessage(message, 'page', link)) return
    const time = Date.now()
    heard()
    switch (message.type) {
      case 'tick':
        relay.send(envelope(link, 'ack', { page, seq: message.seq }))
        break
      case 'seed':
        herd = applySeed(herd, message.records)
        break
      case 'event':
        herd = applyEvent(herd, message.fact, time)
        break
      case 'list':
        problem = message.problem ?? null
        herd = message.error === undefined ? applyList(herd, message, time) : listFailed(herd, message.error)
        break
      case 'tail':
        herd = applyTail(herd, message.id, message, time)
        break
      case 'gone':
        gone = true
        break
      case 'close':
        if (!closePending && pathNow() === ROUTE && marked && typeof bridge.windowControls?.close === 'function') {
          closePending = true
          bridge.windowControls.close()
        }
        break
    }
    publish()
  }))

  function onDismiss(recordId) {
    herd = dismiss(herd, recordId)
    if (link) relay.send(envelope(link, 'dismiss', { page, id: recordId }))
    publish()
  }

  return function View() {
    useEffect(() => {
      mounted = true
      routeEntered = true
      sendHello()
      publish()
      return () => { mounted = false }
    }, [])
    const current = useSyncExternalStore(
      listener => { listeners.add(listener); return () => listeners.delete(listener) },
      () => view
    )
    return h(Panel, { view: current, onDismiss })
  }
}

// -- the main window --------------------------------------------------------------

function mainWindow(ctx, bridge, relay, capabilities, capabilityText, opener) {
  const state = sdk.host.state
  const chats = new Map() // chat key (stored session id when known) -> herd
  const keys = new Map() // live session id -> chat key
  const composers = new Map() // live session id -> mounted composers
  const watchers = new Set()
  const snapshots = []
  const none = newHerd()
  let current
  let disposed = false
  let running = false
  let report = ''
  let sequence = 0
  let soak
  ctx.onDispose(() => { disposed = true })

  const keyFor = sessionId => keys.get(sessionId) ?? sessionId
  const herdFor = key => chats.get(key) ?? none

  function setHerd(key, herd) {
    if (herdFor(key) === herd) return
    chats.delete(key)
    chats.set(key, herd)
    for (const [other, old] of chats) {
      if (chats.size <= CHAT_CAP) break
      if (other !== key && other !== current?.target.key && liveCount(old) === 0) chats.delete(other)
    }
    watchers.forEach(watcher => watcher())
  }

  function send(open, type, fields = {}) {
    if (relay && !disposed) relay.send(envelope(open, type, fields))
  }

  function offer(open) {
    send(open, 'offer', { openedAt: open.openedAt, round: open.round, chat: open.target.key ?? '' })
  }

  // -- which chat

  function remember() {
    windowValue(OPEN_KEY, JSON.stringify({ attempt: current.attempt, openedAt: current.openedAt, target: current.target }))
  }

  /** A reconnect can give the same chat a new live id. The stored id ties the two together. */
  function noteChat(sessionId, storedId) {
    if (!sessionId) return
    const old = keyFor(sessionId)
    const key = storedId && storedId !== sessionId ? storedId : old
    if (key !== old) {
      keys.set(sessionId, key)
      const moved = chats.get(old)
      chats.delete(old)
      if (moved) setHerd(key, applySeed(herdFor(key), moved.records))
    }
    const target = current?.target
    if (!target || (target.sessionId === sessionId) === (target.key === key)) return
    if (target.sessionId === sessionId) target.key = key
    else {
      target.sessionId = sessionId
      current.listAt = 0
      current.tails.clear()
    }
    remember()
  }

  function targetOf(sessionId, storedId) {
    noteChat(sessionId, storedId)
    const profile = state.profile.get()
    const connection = state.connectionId.get()
    const owner = state.focusedSessionId.get() === sessionId ? state.focusedSessionOwner?.get() : null
    return { sessionId: sessionId ?? null, key: sessionId ? keyFor(sessionId) : null, profile, connection,
      unsupportedOwner: Boolean(owner && (owner.profile !== profile || owner.connectionId !== (connection || ''))) }
  }

  const focusedTarget = () => targetOf(state.focusedSessionId.get(), state.focusedStoredSessionId?.get())

  function problemOf(target) {
    if (!target.sessionId) return 'session'
    if (target.unsupportedOwner) return 'owner'
    return state.profile.get() !== target.profile || state.connectionId.get() !== target.connection ? 'profile' : null
  }

  // -- what its children do

  const askList = async sessionId => {
    const reply = await sdk.host.request('subagent.list', { session_id: sessionId }, CALL_TIMEOUT_MS)
    const result = readRows(reply)
    if (!result) throw new Error('Expected subagents array. Received ' + errorText(reply))
    return result
  }

  /** One read, not a poll: it lets the button appear after a reload and corrects a missed finish. */
  async function peek(sessionId) {
    if (state.gateway.get() !== 'open') return
    const requestedAt = Date.now()
    try {
      const result = await askList(sessionId)
      if (disposed) return
      const key = keyFor(sessionId)
      setHerd(key, applyList(herdFor(key), { ...result, requestedAt }, Date.now(), 1))
    } catch {
      // The button simply waits for events.
    }
  }

  for (const type of SUBAGENT_EVENTS) {
    ctx.onEvent(type, event => {
      const sessionId = event?.session_id
      const fact = readEvent(type, event?.payload)
      if (!fact || typeof sessionId !== 'string' || !sessionId) return
      const key = keyFor(sessionId)
      const herd = herdFor(key)
      const time = Date.now()
      // Thinking frames only prove life. One a second per child is plenty.
      if (fact.kind === 'thinking' && herd.records.some(record => record.id === fact.id && time - record.seenAt < 1000)) return
      setHerd(key, applyEvent(herd, fact, time))
      const open = current
      const elsewhere = event.connectionId && open?.target.connection && event.connectionId !== open.target.connection
      if (open?.page && !open.closing && open.target.sessionId === sessionId && !elsewhere) send(open, 'event', { page: open.page, fact })
    })
  }
  ctx.onEvent('message.complete', event => {
    const sessionId = event?.session_id
    if (typeof sessionId === 'string' && liveCount(herdFor(keyFor(sessionId))) > 0) void peek(sessionId)
  })
  ctx.onDispose(state.gateway.subscribe(value => {
    if (value === 'open') for (const sessionId of composers.keys()) void peek(sessionId)
  }))

  // -- polling, only ever started by a heartbeat from the Herd window

  const stillFor = (open, page, sessionId) =>
    !disposed && current === open && !open.closing && open.page === page && open.target.sessionId === sessionId

  async function readList(open) {
    const requestedAt = open.listAt = open.listBusy = Date.now()
    const { page, target } = open
    const sessionId = target.sessionId
    let fields
    const problem = problemOf(target)
    if (problem) fields = { error: problem, problem }
    else {
      try {
        fields = { ...await askList(sessionId), requestedAt }
        open.successfulLists++
        open.mostRows = Math.max(open.mostRows, fields.rows.length)
      } catch (error) {
        fields = { error: errorText(error).slice(0, 500) }
        if (open.listErrors.size < 20) open.listErrors.add(fields.error)
      }
    }
    if (open.listBusy === requestedAt) open.listBusy = 0
    if (!stillFor(open, page, sessionId)) return
    if (fields.rows) setHerd(target.key, applyList(herdFor(target.key), fields, Date.now()))
    send(open, 'list', { ...fields, page })
    if (fields.rows) readTails(open)
  }

  async function readTail(open, recordId, tail) {
    const startedAt = tail.at = tail.busy = Date.now()
    const { page, target: { sessionId } } = open
    let reply
    try {
      reply = await sdk.host.request('subagent.tail', { session_id: sessionId, subagent_id: recordId }, CALL_TIMEOUT_MS)
    } catch {
      // Normal. The pane keeps its text and turns stale by its timestamp.
    }
    if (tail.busy === startedAt) tail.busy = 0
    if (!stillFor(open, page, sessionId)) return
    readTails(open)
    if (!reply) return
    const text = typeof reply.text === 'string' ? reply.text.slice(-TEXT_CAP) : ''
    const available = reply.available === true
    const same = available && tail.text === text
    if (available) tail.text = text
    send(open, 'tail', { page, id: recordId, available, truncated: reply.truncated === true, ...(available && !same ? { text } : {}) })
  }

  function readTails(open) {
    if (problemOf(open.target)) return
    const time = Date.now()
    const live = herdFor(open.target.key).records.filter(record => record.status === 'running' && ownsPane(record))
    for (const recordId of open.tails.keys()) {
      if (!live.some(record => record.id === recordId)) open.tails.delete(recordId)
    }
    for (const record of live) {
      if (!open.tails.has(record.id)) open.tails.set(record.id, { at: 0, busy: 0 })
    }
    const waiting = tail => time - tail.busy <= BUSY_LIMIT_MS
    let free = TAIL_PARALLEL - [...open.tails.values()].filter(waiting).length
    // The text that has waited longest goes first.
    for (const [recordId, tail] of [...open.tails].sort(([, a], [, b]) => a.at - b.at)) {
      if (free <= 0) break
      // Heartbeats land a little early or late. Do not let that stretch 2 s into 3.
      if (time - tail.at < TAIL_MS - 200 || waiting(tail)) continue
      free--
      void readTail(open, recordId, tail)
    }
  }

  function poll(open) {
    const time = Date.now()
    if (time - open.listAt >= LIST_MS - 200 && time - open.listBusy > BUSY_LIMIT_MS) void readList(open)
    readTails(open)
  }

  function pulse() {
    const open = current
    if (!open || open.closing) return
    if (open.openedRound === open.round &&
        (Date.now() - open.offeredFrom <= CYCLE_MS || now() - open.lastHello <= CYCLE_MS)) offer(open)
    if (!open.page || now() - open.lastHello > HEARTBEAT_TTL_MS) return
    const seq = ++sequence
    open.firstTick ??= seq
    open.lastTick = seq
    if (soak?.open === open && now() <= soak.end) soak.sent.add(seq)
    send(open, 'tick', { page: open.page, seq })
  }

  ctx.setInterval(pulse, HEARTBEAT_MS)
  ctx.addEventListener(window, 'pagehide', () => {
    if (current?.page) send(current, 'gone', { page: current.page })
  })
  if (relay) ctx.onDispose(relay.onMessage(message => {
    const open = current
    if (!open || !acceptsMessage(message, 'main', open)) return
    if (message.type === 'hello' && message.round === open.round) {
      open.responders.add(message.page)
      if (message.route !== ROUTE) return
      if (open.page && open.page !== message.page) return
      // A page that was away may have reloaded and lost everything, so start it afresh.
      const first = !open.page || now() - open.lastHello > HEARTBEAT_TTL_MS || message.instance !== open.instance
      open.page = message.page
      open.instance = message.instance
      open.lastHello = now()
      if (open.cycle) recordHello(open.cycle, message, Date.now(), open.earlierPages)
      if (open.closing) return
      send(open, 'welcome', { page: open.page })
      if (first) {
        send(open, 'seed', { page: open.page, records: herdFor(open.target.key).records })
        open.listAt = 0
        open.tails.clear()
      }
      poll(open)
    } else if (message.page === open.page) {
      if (message.type === 'closed' && open.closing) open.closedAt ??= now()
      if (message.type === 'dismiss') setHerd(open.target.key, dismiss(herdFor(open.target.key), message.id))
      if (message.type === 'snapshot' && SELFTEST.runId) {
        snapshots.push(JSON.stringify({ at: message.at, link: message.link, panes: message.panes }))
        if (snapshots.length > SNAPSHOT_CAP) snapshots.shift()
        void saveReport()
      }
      if (message.type === 'ack' && message.seq >= open.firstTick && message.seq <= open.lastTick) {
        open.acked = true
        if (soak?.open === open && soak.sent.has(message.seq) && !soak.acks.has(message.seq)) {
          soak.acks.set(message.seq, Math.min(now(), soak.end))
        }
      }
    }
  }))

  // -- opening

  function newOpen(target, openedAt, attempt) {
    return { opener, attempt, openedAt, target, offeredFrom: Date.now(), round: 0, responders: new Set(),
      listErrors: new Set(), successfulLists: 0, mostRows: 0, lastHello: -Infinity, listAt: 0, listBusy: 0, tails: new Map() }
  }

  function nativeOpen(open) {
    const round = open.round
    void (async () => {
      try {
        if (!capabilities.openSessionWindow || !relay) throw new Error(capabilityText)
        const answer = await bridge.openSessionWindow('herd-panel', { watch: true })
        if (!answer?.ok) throw new Error('openSessionWindow returned ' + errorText(answer))
        if (current === open && open.round === round) {
          open.openedRound = round
          offer(open)
        }
      } catch (error) {
        open.openError = errorText(error)
        if (!running && !disposed) sdk.host.notifyError(error, 'Herd')
      }
    })()
  }

  function start(target, cycle, earlierPages) {
    const open = current = Object.assign(newOpen(target, Date.now(), id()), { cycle, earlierPages })
    remember()
    nativeOpen(open)
    return open
  }

  // After a reload of this window, rejoin the panel that is already open. Opens nothing.
  const before = windowJson(OPEN_KEY)
  if (typeof before?.attempt === 'string' && Number.isFinite(before.openedAt) && before.target) {
    current = newOpen(before.target, before.openedAt, before.attempt)
    current.openedRound = 0
    if (before.target.sessionId && before.target.key) keys.set(before.target.sessionId, before.target.key)
  }

  // -- self-test

  let saving = false
  let unsaved = false
  let saveFailed = false
  async function saveReport() {
    if (saving) { unsaved = true; return }
    saving = true
    try {
      const saved = await ctx.files.writeText(ctx.files.dataFolder, REPORT_FILE, [report, ...snapshots].join('\n') + '\n')
      if (!saved.ok) throw new Error(errorText(saved))
    } catch (error) {
      if (!saveFailed) console.error('[herd-panel] Write ' + REPORT_FILE + ' failed\n' + errorText(error))
      saveFailed = true
    }
    saving = false
    if (unsaved && !disposed) {
      unsaved = false
      void saveReport()
    }
  }

  function waitFor(predicate, until) {
    return new Promise(resolve => {
      if (disposed || predicate?.() || now() >= until) { resolve(); return }
      let cancelCheck
      let cancelDeadline
      const finish = () => {
        cancelCheck?.()
        cancelDeadline()
        resolve()
      }
      cancelDeadline = ctx.setTimeout(finish, Math.ceil(until - now()))
      if (predicate) {
        cancelCheck = ctx.setInterval(() => { if (predicate()) finish() }, 100)
      }
      // Unloading clears scoped timers. Dispose the promise too so a hot
      // reload abandons the old run's continuations.
      pendingWait = finish
    }).finally(() => { pendingWait = null })
  }

  let pendingWait
  ctx.onDispose(() => pendingWait?.())
  ctx.addEventListener(document, 'visibilitychange', () => soak?.visibility.add(document.visibilityState))

  async function runTest(runId) {
    running = true
    report = 'Self-test ' + runId + ' running'
    await waitFor(() => state.gateway.get() === 'open' &&
      (pathNow() === '/' || state.focusedSessionId.get()), now() + 12_000)
    if (disposed) return
    const target = focusedTarget()
    const cycles = []
    const earlierPages = new Set()

    for (let index = 1; index <= SELFTEST.opens && !disposed; index++) {
      const until = now() + CYCLE_MS
      const cycle = newCycle(Date.now(), index)
      const open = start(target, cycle, earlierPages)
      cycles.push(cycle)
      await waitFor(() => open.page || open.openError, until)
      if (disposed) return
      if (!open.page) {
        cycle.errors.push(open.openError ?? 'Timed out waiting for hello.')
        continue
      }
      earlierPages.add(open.page)
      await waitFor(() => open.acked, Math.min(until, now() + 1500))
      if (disposed) return
      open.closing = true
      send(open, 'close', { page: open.page })
      await waitFor(() => open.closedAt !== undefined, until)
      if (disposed) return
      if (open.closedAt <= until) {
        cycle.close = 'pagehide'
        await waitFor(null, Math.min(until, now() + 250))
      } else {
        cycle.errors.push('Timed out waiting for pagehide after requesting close.')
      }
    }

    if (disposed) return
    const finalCycle = newCycle(Date.now(), SELFTEST.opens + 1)
    const final = start(target, finalCycle, earlierPages)
    await waitFor(() => final.page || final.openError, now() + CYCLE_MS)
    if (disposed) return
    const initialPage = final.page
    const firstResponders = new Set(final.responders)
    let focus = false
    let focusCount = 0
    if (initialPage) {
      final.round++
      final.responders.clear()
      nativeOpen(final)
      await waitFor(null, now() + 3000)
      if (disposed) return
      focusCount = final.responders.size
      focus = final.openedRound === final.round && !final.openError && firstResponders.size === 1 &&
        focusCount === 1 && final.responders.has(initialPage)
    }

    let metrics
    if (final.page && SELFTEST.soakSeconds > 0) {
      const startTime = now()
      soak = { open: final, start: startTime, end: startTime + SELFTEST.soakSeconds * 1000,
        sent: new Set(), acks: new Map(), visibility: new Set([document.visibilityState]) }
      await waitFor(null, soak.end)
      await waitFor(() => soak.sent.size === soak.acks.size, now() + 2000)
      if (disposed) return
      metrics = measureSoak(soak)
      soak = null
    }
    if (final.page) {
      await waitFor(() => final.successfulLists || final.listErrors.size, now() + 5000)
      if (disposed) return
    }

    const check = (pass, text) => (pass ? 'PASS ' : 'FAIL ') + text
    const finalCold = finalCycle.cold && finalCycle.route === ROUTE && !finalCycle.stray && finalCycle.errors.length === 0
    const lines = [
      'Self-test ' + runId,
      check(Object.values(capabilities).every(Boolean), 'Capabilities'),
      SELFTEST.opens > 0
        ? check(cycles.every(cycleResult), 'Cold opens ' + cycles.filter(cycleResult).length + '/' + SELFTEST.opens)
        : 'Cold opens skipped (0)',
      ...cycles.map(cycle => check(cycleResult(cycle),
        '#' + cycle.index + ' ' + (cycle.helloMs === null ? 'no hello' : cycle.helloMs + ' ms ' + cycle.route) +
        (cycle.initialRoute && cycle.initialRoute !== cycle.route ? ' via ' + cycle.initialRoute : '') +
        (cycle.helloMs !== null && !cycle.cold ? ' · reused page' : '') +
        (cycle.close ? ' · closed' : '') + (cycle.stray ? ' · stray session detected' : ''))),
      check(finalCold, 'Final open reached a fresh Herd page'),
      check(focus, 'Second open answered by one page (' + focusCount + ')'),
      check(final.acked, 'Tick acknowledged'),
      check(final.successfulLists > 0, 'subagent.list'),
      'Most child rows in one answer: ' + final.mostRows,
      SELFTEST.soakSeconds > 0
        ? check(metrics?.pass, 'Soak ' + SELFTEST.soakSeconds + ' s' + (metrics ?
          ' · sent ' + metrics.ticks + ', acked ' + metrics.acknowledgements +
          ', max gap ' + Math.round(metrics.longestGap) + ' ms, main ' + metrics.visibility.join('/') : ''))
        : 'Soak skipped (0 s)',
      ...cycles.flatMap(cycle => cycle.errors.map(error => '#' + cycle.index + ' ' + error)),
      ...finalCycle.errors,
      ...(final.openError ? [final.openError] : []),
      ...final.listErrors
    ]
    report = lines.join('\n')
    running = false
    await saveReport()
  }

  if (SELFTEST.runId && !ctx.storage.get('self-test.' + SELFTEST.runId, false)) {
    ctx.storage.set('self-test.' + SELFTEST.runId, true)
    if (ctx.storage.get('self-test.' + SELFTEST.runId, false)) {
      ctx.setTimeout(() => {
        void runTest(SELFTEST.runId).catch(error => {
          report += '\nFAIL Self-test exception\n' + errorText(error)
          console.error('[herd-panel] ' + report)
          running = false
          void saveReport()
        })
      }, 0)
    } else {
      console.error('[herd-panel] Could not persist the run ID. Self-test skipped.')
    }
  }

  // -- button and command

  const supported = Object.values(capabilities).every(Boolean)
  const watch = watcher => {
    watchers.add(watcher)
    return () => watchers.delete(watcher)
  }

  function HerdButton() {
    const { sessionId, storedSessionId } = sdk.useComposerSession()
    useEffect(() => {
      if (!sessionId) return
      noteChat(sessionId, storedSessionId)
      composers.set(sessionId, (composers.get(sessionId) ?? 0) + 1)
      void peek(sessionId)
      return () => {
        const left = composers.get(sessionId) - 1
        if (left) composers.set(sessionId, left)
        else composers.delete(sessionId)
      }
    }, [sessionId, storedSessionId])
    const count = useSyncExternalStore(watch, () => sessionId ? liveCount(herdFor(keyFor(sessionId))) : 0)
    if (!count) return null
    return h('div', { className: 'composer-no-drag', style: { display: 'flex', padding: '0 0.5rem 0.25rem' } },
      h(Button, { type: 'button', variant: 'secondary', size: 'xs', title: 'Watch this chat\'s subagents in their own window',
        onClick: () => { if (!running) start(targetOf(sessionId, storedSessionId)) } }, 'Herd (' + count + ')'))
  }

  if (!supported) return
  ctx.register({ id: 'open', area: sdk.COMPOSER_AREAS?.top ?? 'composer.top', render: () => h(HerdButton) })
  ctx.register({ id: 'command', area: sdk.PALETTE_AREA ?? 'palette', data: {
    id: 'herd-panel.open', label: 'Open Herd panel', keywords: ['herd', 'subagents', 'children', 'watch'],
    detail: () => {
      const sessionId = state.focusedSessionId.get()
      const count = sessionId ? liveCount(herdFor(keyFor(sessionId))) : 0
      return count ? count + ' running' : ''
    },
    run: () => {
      if (running) return
      const target = focusedTarget()
      if (target.sessionId) start(target)
      else sdk.host.notify({ kind: 'info', message: 'Open a chat first. The Herd panel shows one chat\'s subagents.' })
    }
  } })
}

export default {
  id: 'herd-panel',
  name: 'Herd',
  description: 'A window with one live pane for each running subagent',
  register(ctx) {
    const bridge = window.hermesDesktop
    const relay = typeof bridge?.windowRelay?.send === 'function' &&
      typeof bridge.windowRelay.onMessage === 'function' ? bridge.windowRelay : null
    const capabilities = {
      openSessionWindow: typeof bridge?.openSessionWindow === 'function',
      windowRelay: Boolean(relay),
      useComposerSession: typeof sdk.useComposerSession === 'function'
    }
    const capabilityText = Object.entries(capabilities).map(([name, exists]) =>
      name + ' ' + (exists ? 'PASS' : 'FAIL')).join('\n')
    console.info('[herd-panel] ' + capabilityText)
    const role = windowRole(window.location.search, window.location.protocol)
    if (role === 'other') return
    const windowId = windowValue(WINDOW_KEY) ?? id()
    windowValue(WINDOW_KEY, windowId)
    if (role === 'main') {
      mainWindow(ctx, bridge, relay, capabilities, capabilityText, windowId)
      return
    }
    const View = watchPage(ctx, bridge, relay, windowId)
    ctx.register({ id: 'page', area: sdk.ROUTES_AREA ?? 'routes', data: { path: ROUTE }, render: () => h(View) })
  }
}
