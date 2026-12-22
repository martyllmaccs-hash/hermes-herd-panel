export const CHANNEL = 'herd-panel'
export const VERSION = 1
// Hermes opens the window at '/' + the session key, before any disk plugin loads.
export const LAUNCH = '/herd-panel'
// The page must live on a DIFFERENT path. KeptChatRoutes (route-cover.tsx) is
// built with React Compiler, which remembers "is this path a chat?" per
// pathname. LAUNCH is judged a chat before the plugin registers and is never
// judged again, so a page registered there is never drawn.
export const ROUTE = '/herd-view'
// Logged Hermes window boots on the P1 run from 3 to 26 seconds.
export const CYCLE_MS = 45_000
export const HEARTBEAT_MS = 1_000
export const HEARTBEAT_TTL_MS = 5_000

// The app's own poll rates (use-subagent-snapshot.ts, subagent-transcript.tsx).
export const LIST_MS = 5_000
export const TAIL_MS = 2_000
// A busy server can need many seconds. Giving up early throws the answer away and asks again,
// which slows it further, so wait long and ask for only a few texts at once.
export const CALL_TIMEOUT_MS = 15_000
export const TAIL_PARALLEL = 3
// Steer and Stop. The server may need well over 15 s, so the main window waits 30 s for the gateway,
// and the Herd window waits a little longer for the main window before it says "no answer".
export const CONTROL_TIMEOUT_MS = 30_000
export const CONTROL_WAIT_MS = CONTROL_TIMEOUT_MS + 5_000
// The first click on Stop arms it. The second must come within this time.
export const STOP_ARM_MS = 4_000
// A stop the gateway took, on a child that still runs after this long, may be asked again.
export const STOP_RETRY_MS = 30_000
export const STEER_CAP = 2_000
const REASON_CAP = 500
const REQUEST_CAP = 200
// Two missed list polls plus slack. One slow call must not raise an alarm.
export const STALE_MS = 12_000
export const SHRINK_MS = 30_000
export const QUEUED_GRACE_MS = 120_000
export const TEXT_CAP = 16_384
const SUMMARY_CAP = 8_000
const LINE_CAP = 220
const ACTIVITY_CAP = 24
export const RECORD_CAP = 40
const RETIRED_CAP = 500

const TO_PAGE = ['offer', 'welcome', 'tick', 'seed', 'event', 'list', 'tail', 'gone', 'close', 'result']
const TO_MAIN = ['hello', 'ack', 'closed', 'dismiss', 'snapshot', 'control']
const ACTIONS = ['steer', 'stop']
export const OUTCOMES = ['queued', 'stopping', 'finished', 'rejected', 'error', 'timeout', 'refused']

export function envelope(link, type, fields = {}) {
  return { ...fields, channel: CHANNEL, version: VERSION, opener: link.opener, attempt: link.attempt, type }
}

export function acceptsMessage(message, receiver, link) {
  if (!message || message.channel !== CHANNEL || message.version !== VERSION ||
      typeof message.opener !== 'string' || !message.opener ||
      typeof message.attempt !== 'string' || !message.attempt) return false

  if (receiver === 'main' ? !TO_MAIN.includes(message.type) : !TO_PAGE.includes(message.type)) return false
  if (link && (message.opener !== link.opener || message.attempt !== link.attempt)) return false
  if (message.type === 'offer') {
    return Number.isFinite(message.openedAt) && Number.isSafeInteger(message.round) && typeof message.chat === 'string'
  }
  if (typeof message.page !== 'string' || !message.page) return false
  if (receiver === 'page' && message.page !== link?.page) return false
  if (message.type === 'hello') {
    return typeof message.route === 'string' && typeof message.initialRoute === 'string' &&
      Number.isFinite(message.bornAt) && Number.isSafeInteger(message.round) &&
      typeof message.stray === 'boolean' && Array.isArray(message.errors) &&
      message.errors.every(error => typeof error === 'string')
  }
  if (message.type === 'tick' || message.type === 'ack') {
    return Number.isSafeInteger(message.seq) && message.seq > 0
  }
  const hasId = value => Boolean(value) && typeof value.id === 'string' && value.id !== ''
  const nonEmpty = value => typeof value === 'string' && value !== ''
  switch (message.type) {
    case 'list':
      return typeof message.error === 'string' ||
        (Array.isArray(message.rows) && message.rows.every(hasId) && Array.isArray(message.delegations) &&
          Number.isFinite(message.requestedAt))
    case 'seed': return Array.isArray(message.records) && message.records.every(hasId)
    case 'event': return Boolean(message.fact) && typeof message.fact.kind === 'string'
    case 'tail': return hasId(message) && (message.text === undefined || typeof message.text === 'string')
    case 'dismiss': return hasId(message)
    case 'snapshot': return Array.isArray(message.panes)
    case 'control':
      return nonEmpty(message.requestId) && typeof message.chat === 'string' && hasId(message) &&
        ACTIONS.includes(message.action) &&
        (message.action !== 'steer' || (typeof message.text === 'string' && message.text.trim() !== '' &&
          message.text.length <= STEER_CAP))
    case 'result':
      return nonEmpty(message.requestId) && hasId(message) && ACTIONS.includes(message.action) &&
        OUTCOMES.includes(message.outcome) && (message.reason === undefined || typeof message.reason === 'string')
  }
  return true
}

/** A page that reloads (or is hot-reloaded) may rejoin the invite it had already accepted, however old. */
export function claimsOffer(saved, offer) {
  return Boolean(saved?.opener && saved.attempt) && saved.opener === offer.opener && saved.attempt === offer.attempt
}

export function windowRole(search, protocol) {
  if (protocol !== 'file:') return 'other'
  const query = new URLSearchParams(search)
  if (!query.has('win') && !query.has('peer') && !query.has('profileWindow')) return 'main'

  // P1's native URL for exactly openSessionWindow('herd-panel', { watch: true }).
  if ([...query].length === 3 && query.get('win') === 'secondary' &&
      query.get('watch') === '1' && query.get('connectionId') === '') return 'watch'
  return 'other'
}

export function pendingOpen({ role, path, marked, bornAt, activeSessionId }, offer, now) {
  if (role !== 'watch' || (path !== ROUTE && path !== LAUNCH && path !== '/')) return false
  if (now < offer.openedAt || now - offer.openedAt > CYCLE_MS) return false
  // An already marked Herd document may receive a new invite after a main
  // reload. A bare draft must have been born after this native open was sent.
  return path !== '/' || (!activeSessionId && (marked || (bornAt >= offer.openedAt && bornAt <= now)))
}

export function newCycle(startedAt, index) {
  return { index, startedAt, helloMs: null, route: null, initialRoute: null,
    cold: false, stray: false, errors: [], close: null }
}

export function recordHello(cycle, message, now, earlierPages) {
  if (cycle.helloMs === null) {
    cycle.helloMs = now - cycle.startedAt
    cycle.route = message.route
    cycle.initialRoute = message.initialRoute
    cycle.cold = !earlierPages.has(message.page) && message.bornAt >= cycle.startedAt
  }
  cycle.stray ||= message.stray
  for (const error of message.errors) {
    if (!cycle.errors.includes(error)) cycle.errors.push(error)
  }
}

export function cycleResult(cycle) {
  return cycle.helloMs !== null && cycle.helloMs <= CYCLE_MS && cycle.route === ROUTE &&
    cycle.cold && !cycle.stray && cycle.errors.length === 0 && Boolean(cycle.close)
}

export function measureSoak(soak) {
  const times = [soak.start, ...soak.acks.values(), soak.end].sort((a, b) => a - b)
  let longestGap = 0
  for (let i = 1; i < times.length; i++) {
    longestGap = Math.max(longestGap, times[i] - times[i - 1])
  }
  const ticks = soak.sent.size
  const acknowledgements = soak.acks.size
  const expected = Math.max(1, Math.floor((soak.end - soak.start) / 1000) - 1)
  return { ticks, acknowledgements, longestGap, visibility: [...soak.visibility],
    pass: ticks >= expected && acknowledgements === ticks && longestGap <= 3000 }
}

// -- herd: what is known about one chat's children ----------------------------
// Pure and immutable. Both windows run it: the main window to count children and
// keep results, the Herd window to draw. All times are Date.now() milliseconds.

export const SUBAGENT_EVENTS = ['subagent.spawn_requested', 'subagent.start', 'subagent.thinking',
  'subagent.tool', 'subagent.progress', 'subagent.complete']

const ENDINGS = new Map([['completed', 'completed'], ['failed', 'failed'], ['error', 'failed'], ['timeout', 'failed'],
  ['interrupted', 'interrupted'], ['cancelled', 'interrupted'], ['canceled', 'interrupted']])

const LABELS = { queued: 'Queued', running: 'Running', completed: 'Done', failed: 'Failed',
  interrupted: 'Interrupted', unknown: 'Ended, result unknown' }

const textOf = (value, cap) => typeof value === 'string' && value ? value.slice(0, cap) : null
const numberOf = value => typeof value === 'number' && Number.isFinite(value) ? value : null
const epochMs = value => numberOf(value) > 0 ? value * 1000 : null

function oneLine(value) {
  const line = (value ?? '').replace(/\s+/g, ' ').trim()
  return line.length > LINE_CAP ? line.slice(0, LINE_CAP - 1) + '…' : line
}

function toolLine(name, preview) {
  const label = name.split('_').filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ') || name
  const detail = oneLine(preview)
  return detail ? label + '("' + detail + '")' : label
}

export const isLive = record => record.status === 'queued' || record.status === 'running'
const isKnownEnd = record => !isLive(record) && record.status !== 'unknown'
// Depth 0 is a direct child of the chat, whatever its parent_id says.
const isNested = record => Boolean(record.parentId) && record.depth !== 0
export const ownsPane = record => !isNested(record) || record.promoted

export function newHerd() {
  return { records: [], retired: [], listOkAt: null, listError: null }
}

function newRecord(id, now) {
  return { id, parentId: null, depth: null, promoted: false, goal: '', model: null, delegationId: null, taskIndex: null,
    status: 'queued', startedAt: null, endedAt: null, durationMs: null, seenAt: now, listed: false, misses: 0,
    tool: null, toolPreview: null, toolAt: null, toolCount: null, activity: [], summary: null,
    text: '', textAt: null, textCut: false, textOk: null, dismissed: false }
}

/** One gateway frame, reduced to the fields the panel uses. Null when it is not a subagent frame. */
export function readEvent(type, payload) {
  if (!SUBAGENT_EVENTS.includes(type) || !payload || typeof payload !== 'object') return null
  const kind = type.slice('subagent.'.length)
  const status = textOf(payload.status, 40)
  const took = numberOf(payload.duration_seconds)
  const fact = {
    kind, status, id: textOf(payload.subagent_id, 200), parentId: textOf(payload.parent_id, 200),
    depth: numberOf(payload.depth), goal: textOf(payload.goal, 2000), model: textOf(payload.model, 200),
    delegationId: textOf(payload.delegation_id, 200), taskIndex: numberOf(payload.task_index),
    toolCount: numberOf(payload.tool_count)
  }
  if (kind === 'tool') {
    fact.tool = textOf(payload.tool_name, 200)
    fact.toolPreview = oneLine(textOf(payload.tool_preview, 2000) ?? textOf(payload.text, 2000))
  }
  if (kind === 'progress') fact.line = oneLine(textOf(payload.text, 2000))
  if (kind === 'complete') {
    fact.durationMs = took === null ? null : took * 1000
    fact.summary = textOf(payload.summary, SUMMARY_CAP) ?? textOf(payload.text, SUMMARY_CAP) ??
      (status === 'timeout' ? 'Timed out' + (took === null ? '' : ' after ' + Math.round(took) + 's') : null)
  }
  return fact
}

/** A subagent.list reply, reduced the same way. Null when the reply has no roster. */
export function readRows(reply) {
  if (!Array.isArray(reply?.subagents)) return null
  const rows = reply.subagents.filter(row => row && textOf(row.subagent_id, 200)).map(row => ({
    id: textOf(row.subagent_id, 200), parentId: textOf(row.parent_id, 200), depth: numberOf(row.depth),
    goal: textOf(row.goal, 2000), model: textOf(row.model, 200), delegationId: textOf(row.delegation_id, 200),
    startedAt: epochMs(row.started_at), status: textOf(row.status, 40), toolCount: numberOf(row.tool_count),
    lastTool: textOf(row.last_tool, 200)
  }))
  const delegations = (Array.isArray(reply.delegations) ? reply.delegations : [])
    .filter(row => row && textOf(row.delegation_id, 200)).map(row => ({
      delegationId: textOf(row.delegation_id, 200), taskIndex: numberOf(row.task_index) ?? 0,
      status: textOf(row.status, 40), goal: textOf(row.goal, 2000), error: textOf(row.error, SUMMARY_CAP),
      completedAt: epochMs(row.completed_at)
    }))
  return { rows, delegations }
}

function identity(record, fact) {
  const next = { ...record }
  for (const key of ['parentId', 'depth', 'goal', 'model', 'delegationId', 'taskIndex', 'toolCount']) {
    next[key] = fact[key] ?? record[key]
  }
  return next
}

function settle(herd, records) {
  let excess = records.length - RECORD_CAP
  if (excess <= 0) return { ...herd, records }
  const retired = [...herd.retired]
  const kept = records.filter(record => {
    const spare = !isLive(record) && (record.status === 'completed' || record.dismissed || !ownsPane(record))
    if (excess <= 0 || !spare) return true
    excess--
    retired.push(record.id)
    return false
  })
  return { ...herd, records: kept, retired: retired.slice(-RETIRED_CAP) }
}

const put = (herd, record) => settle(herd, herd.records.some(other => other.id === record.id)
  ? herd.records.map(other => other.id === record.id ? record : other)
  : [...herd.records, record])

export function applyEvent(herd, fact, now) {
  if (!fact) return herd
  let id = fact.id
  if (!id) {
    // Older emitters omit the id. Guess only when a single running child fits.
    const fits = herd.records.filter(record => isLive(record) && fact.goal && record.goal === fact.goal &&
      (record.taskIndex === null || fact.taskIndex === null || record.taskIndex === fact.taskIndex))
    if (fits.length !== 1) return herd
    id = fits[0].id
  }
  const known = herd.records.find(record => record.id === id)
  if (herd.retired.includes(id) || (known && isKnownEnd(known))) return herd
  if (!known && !['spawn_requested', 'start', 'complete'].includes(fact.kind)) return herd

  const next = { ...identity(known ?? newRecord(id, now), fact), seenAt: now, misses: 0 }
  if (fact.kind === 'complete') {
    next.status = ENDINGS.get(fact.status) ?? 'unknown'
    next.endedAt = now
    next.durationMs = fact.durationMs ?? (next.startedAt === null ? null : Math.max(0, now - next.startedAt))
    next.summary = fact.summary
    return put(herd, next)
  }

  if (next.status !== 'running') {
    const waiting = fact.kind === 'spawn_requested' || (fact.status === 'queued' && fact.kind !== 'start')
    next.status = waiting ? 'queued' : 'running'
  }
  next.endedAt = null
  if (fact.kind === 'start') next.startedAt ??= now
  if (fact.tool) Object.assign(next, { tool: fact.tool, toolPreview: fact.toolPreview, toolAt: now })
  const line = fact.tool ? toolLine(fact.tool, fact.toolPreview) : fact.line
  if (line && next.activity.at(-1) !== line) next.activity = [...next.activity, line].slice(-ACTIVITY_CAP)
  return put(herd, next)
}

/** missLimit: how many answers in a row must leave a child out before it counts as gone. Two when
 *  polling, because the list can drop a child just before its finish event arrives. */
export function applyList(herd, { rows, delegations, requestedAt }, now, missLimit = 2) {
  const records = new Map(herd.records.map(record => [record.id, record]))
  const listed = new Set(rows.map(row => row.id))

  for (const row of [...rows].sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || 0)) {
    const known = records.get(row.id)
    if (herd.retired.includes(row.id) || (known && isKnownEnd(known))) continue
    const next = { ...identity(known ?? newRecord(row.id, now), row), seenAt: now, misses: 0, listed: true, endedAt: null }
    next.startedAt = row.startedAt ?? next.startedAt
    const ending = ENDINGS.get(row.status)
    next.status = ending ?? (row.status === 'queued' && known?.status !== 'running' ? 'queued' : 'running')
    if (ending) next.endedAt = now
    // An event newer than this request knows better than the row does.
    if (row.lastTool && row.lastTool !== next.tool && (next.toolAt ?? 0) < requestedAt) {
      Object.assign(next, { tool: row.lastTool, toolPreview: null, toolAt: requestedAt })
    }
    records.set(row.id, next)
  }

  for (const record of [...records.values()]) {
    if (listed.has(record.id) || isKnownEnd(record)) continue
    const failure = delegations.find(row => row.delegationId === record.delegationId &&
      (record.taskIndex === null ? row.goal === record.goal : row.taskIndex === record.taskIndex))
    if (failure) {
      records.set(record.id, { ...record, status: ENDINGS.get(failure.status) ?? 'failed', summary: failure.error,
        endedAt: failure.completedAt ?? now })
    } else if (isLive(record) && record.seenAt < requestedAt) {
      const misses = record.misses + 1
      const patient = record.status === 'queued' && !record.listed && now - record.seenAt <= QUEUED_GRACE_MS
      records.set(record.id, { ...record, misses, status: misses >= missLimit && !patient ? 'unknown' : record.status })
    }
  }

  // A running nested child whose parent is nowhere to be found must not be invisible.
  for (const record of [...records.values()]) {
    if (isLive(record) && !ownsPane(record) && !records.has(record.parentId)) {
      records.set(record.id, { ...record, promoted: true })
    }
  }
  return settle({ ...herd, listOkAt: now, listError: null }, [...records.values()])
}

/** A failed or timed-out call says nothing about the children. */
export function listFailed(herd, error) {
  return { ...herd, listError: error }
}

/** An unchanged reply is relayed without its text. */
export function applyTail(herd, id, reply, now) {
  const record = herd.records.find(other => other.id === id)
  if (!record || !isLive(record)) return herd
  if (!reply.available) return record.textOk === false ? herd : put(herd, { ...record, textOk: false })
  const next = { ...record, textOk: true, textAt: now, seenAt: now }
  if (typeof reply.text === 'string') {
    next.text = reply.text.slice(-TEXT_CAP)
    next.textCut = Boolean(reply.truncated) || reply.text.length > TEXT_CAP
  }
  return put(herd, next)
}

export function applySeed(herd, seeds) {
  let next = herd
  for (const seed of seeds) {
    const known = next.records.find(record => record.id === seed.id)
    if (next.retired.includes(seed.id)) continue
    if (!known || (isKnownEnd(seed) && !isKnownEnd(known))) next = put(next, seed)
    else if (seed.dismissed && !known.dismissed && !isLive(known)) next = put(next, { ...known, dismissed: true })
  }
  return next
}

export function dismiss(herd, id) {
  const record = herd.records.find(other => other.id === id)
  return !record || isLive(record) || record.dismissed ? herd : put(herd, { ...record, dismissed: true })
}

/** Running children with a pane of their own, or that would get one. */
export function liveCount(herd) {
  return herd.records.filter(record => isLive(record) &&
    (ownsPane(record) || !herd.records.some(other => other.id === record.parentId))).length
}

export function layout(herd, now) {
  const byId = new Map(herd.records.map(record => [record.id, record]))
  const nested = new Map()
  for (const record of herd.records) {
    if (!isLive(record) || ownsPane(record)) continue
    const seen = new Set()
    let parent = byId.get(record.parentId)
    while (parent && !ownsPane(parent) && !seen.has(parent.id)) {
      seen.add(parent.id)
      parent = byId.get(parent.parentId)
    }
    if (parent && ownsPane(parent)) nested.set(parent.id, (nested.get(parent.id) ?? 0) + 1)
  }
  const panes = []
  const chips = []
  for (const record of herd.records) {
    if (!ownsPane(record)) continue
    const open = isLive(record) || nested.has(record.id) ||
      (record.status === 'completed' ? now - record.endedAt < SHRINK_MS : !record.dismissed)
    if (open) panes.push(record)
    else chips.push(record)
  }
  return { panes, chips, nested }
}

export function columnsFor(count, width) {
  return Math.max(1, Math.min(Math.ceil(Math.sqrt(count)), Math.floor(width / 320)) || 1)
}

export function duration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const pad = value => String(value).padStart(2, '0')
  if (total < 60) return total + 's'
  if (total < 3600) return Math.floor(total / 60) + 'm ' + pad(total % 60) + 's'
  return Math.floor(total / 3600) + 'h ' + pad(Math.floor(total / 60) % 60) + 'm'
}

const NO_SUMMARY = {
  completed: 'It finished without a summary.',
  failed: 'It failed without giving a reason.',
  interrupted: 'It was interrupted.',
  unknown: 'It is no longer running, and no usable finish message arrived. The chat may have its result.'
}

/** The backend stamps transcript lines with its own clock (UTC on a typical server) and never says
 *  which zone, so the stamp would only mislead. Elapsed time is in the header. */
export function plainTail(text) {
  return text.replace(/^\d{2}:\d{2}:\d{2} (?=\w+ *\|)/gm, '')
}

/** What one pane may say. When the link is down, `now` is the moment of last contact, so nothing runs on. */
export function paneView(record, now, linked) {
  const live = isLive(record)
  const stale = live && now - record.seenAt > STALE_MS
  const uncertain = live && (stale || !linked)
  const until = record.status === 'unknown' || stale ? record.seenAt : live ? now : record.endedAt
  const ms = record.durationMs ?? (record.startedAt === null ? null : until - record.startedAt)
  const view = {
    goal: record.goal || 'No goal given', model: record.model, uncertain, moving: record.status === 'running' && !uncertain,
    label: uncertain ? LABELS[record.status] + ' when last seen' : LABELS[record.status],
    elapsed: ms === null ? null : duration(ms),
    quiet: stale && linked ? 'No news for ' + duration(now - record.seenAt) : null,
    // The backend reports tool starts only, so this is the last tool, not proof that it still runs.
    tool: record.tool ? toolLine(record.tool, record.toolPreview) : null,
    note: null, body: ''
  }
  if (live) {
    view.body = plainTail(record.text) || record.activity.join('\n') ||
      (record.status === 'queued' ? 'Not started yet.' : 'Waiting for the first activity.')
    if (record.textOk === false) {
      view.note = 'Live text unavailable, showing ' + (record.text ? 'the last text received' : 'tool activity')
    } else if (!stale && record.textAt !== null && now - record.textAt > STALE_MS) {
      view.note = 'Text is ' + duration(now - record.textAt) + ' behind'
    } else if (record.textCut) view.note = 'Showing the end of the text'
    return view
  }
  const last = plainTail(record.text) || record.activity.join('\n')
  view.body = record.summary || NO_SUMMARY[record.status] + (last ? '\n\nLast text received:\n' + last : '')
  return view
}

export function linkState({ contactAt, gone }, now) {
  if (gone) return 'closed'
  if (contactAt === null) return 'waiting'
  return now - contactAt > HEARTBEAT_TTL_MS ? 'silent' : 'live'
}

const PROBLEMS = {
  session: 'That chat has no live session yet.',
  owner: 'That chat belongs to another profile or connection, which the panel cannot read.',
  profile: 'The main window has switched profile or connection. Switch back to update this panel.'
}

export function panelNotice(link, herd, problem, now) {
  if (link === 'waiting') return 'Waiting for the main window.'
  if (link === 'closed') return 'Main window closed. Showing the last known state.'
  if (link === 'silent') return 'The main window is not responding. Showing the last known state.'
  if (problem) return PROBLEMS[problem] ?? null
  if (!herd.listError) return null
  if (herd.listOkAt === null) return 'The subagent list is not answering yet. Trying again.'
  if (now - herd.listOkAt > STALE_MS && herd.records.some(record => now - record.seenAt <= STALE_MS)) {
    return 'The server is slow. Status is current, but live text may be behind.'
  }
  return now - herd.listOkAt > STALE_MS
    ? 'The subagent list is not answering. Showing the last known state from ' + duration(now - herd.listOkAt) + ' ago.'
    : null
}

export function snapshotPanes(herd, now) {
  const { panes, chips, nested } = layout(herd, now)
  return herd.records.filter(record => panes.includes(record) || chips.includes(record)).map(record => ({
    id: record.id, goal: record.goal.slice(0, 120), status: record.status,
    place: panes.includes(record) ? 'pane' : 'chip', nested: nested.get(record.id) ?? 0,
    textLength: record.text.length, startedAt: record.startedAt, endedAt: record.endedAt,
    seenAt: record.seenAt, textAt: record.textAt
  }))
}

// -- steer and stop -------------------------------------------------------------
// The Herd window asks, the main window judges and calls the gateway, the Herd window shows the answer.

/** Decides, before the gateway is asked, whether a request may go. Null means go. Anything else is the
 *  answer to give at once. `chat` is the key of the chat this panel was opened for. */
export function judgeControl(herd, request, chat) {
  const record = chat && request.chat === chat ? herd.records.find(other => other.id === request.id) : null
  if (!record) return { outcome: 'refused', reason: 'That subagent is not part of this chat.' }
  if (isKnownEnd(record) || record.status === 'unknown') return { outcome: 'finished' }
  if (record.status === 'queued') return { outcome: 'refused', reason: 'It has not started yet.' }
  return null
}

const cut = (text, cap = REASON_CAP) => text.length > cap ? text.slice(0, cap - 1) + '…' : text

/** What the gateway's answer to subagent.steer / subagent.interrupt means. The gateway says only
 *  status "queued" or "rejected" for a steer, and found true or false for a stop. */
export function controlOutcome(action, id, reply) {
  const odd = () => ({ outcome: 'error',
    reason: 'The gateway gave an unexpected answer. Received ' + cut(JSON.stringify(reply) ?? String(reply), 200) })
  if (!reply || typeof reply !== 'object') return odd()
  if (typeof reply.subagent_id === 'string' && reply.subagent_id !== id) {
    return { outcome: 'error', reason: 'The gateway answered about another subagent, so the answer was not used.' }
  }
  if (action === 'steer') {
    if (reply.status === 'queued') return { outcome: 'queued' }
    return reply.status === 'rejected' ? { outcome: 'rejected' } : odd()
  }
  if (reply.found === true) return { outcome: 'stopping' }
  return reply.found === false ? { outcome: 'finished' } : odd()
}

/** A call that returned no answer: it timed out, or the gateway or the link refused it. */
export function controlFailure(error) {
  const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : ''
  if (/timed out/i.test(message)) return { outcome: 'timeout' }
  const code = Number.isFinite(error?.code) ? ' (code ' + error.code + ')' : ''
  return { outcome: 'error', reason: cut((message || 'The call failed without a reason.') + code) }
}

/** The plain words for one answer. `lost` is the Herd window's own: the main window went quiet. */
export function controlText(outcome, action, reason) {
  switch (outcome) {
    case 'queued': return 'Queued, lands after its current tool call'
    case 'stopping': return 'Stop requested. Waiting for the subagent to report that it has stopped.'
    case 'finished': return 'Already finished'
    case 'timeout': return 'No answer yet. It may still have arrived.'
    case 'lost': return 'Lost contact with the main window. It may still have arrived.'
    case 'rejected': return 'Not accepted. The gateway gave no reason. The subagent may have just finished, or no longer takes instructions.'
    default: return 'Not accepted: ' + (reason || 'no reason given')
  }
}

/** The main window's memory of requests it has seen, so a repeat is never acted on twice. */
export function rememberRequest(seen, requestId, entry) {
  seen.delete(requestId)
  seen.set(requestId, entry)
  for (const old of seen.keys()) {
    if (seen.size <= REQUEST_CAP) break
    seen.delete(old)
  }
}
