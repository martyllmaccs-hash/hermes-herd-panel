import * as sdk from '@hermes/plugin-sdk'
import { createElement as h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

// Off while runId is empty. With a runId it opens the panel on the focused chat, runs the window
// checks once, and keeps adding a snapshot of the panes to REPORT_FILE every 5 s.
const SELFTEST = { runId: '', opens: 10, soakSeconds: 0 }

const CHANNEL = 'herd-panel'
const VERSION = 1
// Hermes opens the window at '/' + the session key, before any disk plugin loads.
const LAUNCH = '/herd-panel'
// The page must live on a DIFFERENT path. KeptChatRoutes (route-cover.tsx) is
// built with React Compiler, which remembers "is this path a chat?" per
// pathname. LAUNCH is judged a chat before the plugin registers and is never
// judged again, so a page registered there is never drawn.
const ROUTE = '/herd-view'
// Logged Hermes window boots on the P1 run from 3 to 26 seconds.
const CYCLE_MS = 45_000
const HEARTBEAT_MS = 1_000
const HEARTBEAT_TTL_MS = 5_000

// The app's own poll rates (use-subagent-snapshot.ts, subagent-transcript.tsx).
const LIST_MS = 5_000
const TAIL_MS = 2_000
// A busy server can need many seconds. Giving up early throws the answer away and asks again,
// which slows it further, so wait long and ask for only a few texts at once.
const CALL_TIMEOUT_MS = 15_000
const TAIL_PARALLEL = 3
// Steer and Stop. The server may need well over 15 s, so the main window waits 30 s for the gateway,
// and the Herd window waits a little longer for the main window before it says "no answer".
const CONTROL_TIMEOUT_MS = 30_000
const CONTROL_WAIT_MS = CONTROL_TIMEOUT_MS + 5_000
// The first click on Stop arms it. The second must come within this time.
const STOP_ARM_MS = 4_000
// A stop the gateway took, on a child that still runs after this long, may be asked again.
const STOP_RETRY_MS = 30_000
const STEER_CAP = 2_000
const REASON_CAP = 500
const REQUEST_CAP = 200
// Two missed list polls plus slack. One slow call must not raise an alarm.
const STALE_MS = 12_000
const SHRINK_MS = 30_000
const QUEUED_GRACE_MS = 120_000
const TEXT_CAP = 16_384
const SUMMARY_CAP = 8_000
const LINE_CAP = 220
const ACTIVITY_CAP = 24
const RECORD_CAP = 40
const RETIRED_CAP = 500

const TO_PAGE = ['offer', 'welcome', 'tick', 'seed', 'event', 'list', 'tail', 'gone', 'close', 'result']
const TO_MAIN = ['hello', 'ack', 'closed', 'dismiss', 'snapshot', 'control']
const ACTIONS = ['steer', 'stop']
const OUTCOMES = ['queued', 'stopping', 'finished', 'rejected', 'error', 'timeout', 'refused']

function envelope(link, type, fields = {}) {
  return { ...fields, channel: CHANNEL, version: VERSION, opener: link.opener, attempt: link.attempt, type }
}

function acceptsMessage(message, receiver, link) {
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
function claimsOffer(saved, offer) {
  return Boolean(saved?.opener && saved.attempt) && saved.opener === offer.opener && saved.attempt === offer.attempt
}

function windowRole(search, protocol) {
  if (protocol !== 'file:') return 'other'
  const query = new URLSearchParams(search)
  if (!query.has('win') && !query.has('peer') && !query.has('profileWindow')) return 'main'

  // P1's native URL for exactly openSessionWindow('herd-panel', { watch: true }).
  if ([...query].length === 3 && query.get('win') === 'secondary' &&
      query.get('watch') === '1' && query.get('connectionId') === '') return 'watch'
  return 'other'
}

function pendingOpen({ role, path, marked, bornAt, activeSessionId }, offer, now) {
  if (role !== 'watch' || (path !== ROUTE && path !== LAUNCH && path !== '/')) return false
  if (now < offer.openedAt || now - offer.openedAt > CYCLE_MS) return false
  // An already marked Herd document may receive a new invite after a main
  // reload. A bare draft must have been born after this native open was sent.
  return path !== '/' || (!activeSessionId && (marked || (bornAt >= offer.openedAt && bornAt <= now)))
}

function newCycle(startedAt, index) {
  return { index, startedAt, helloMs: null, route: null, initialRoute: null,
    cold: false, stray: false, errors: [], close: null }
}

function recordHello(cycle, message, now, earlierPages) {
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

function cycleResult(cycle) {
  return cycle.helloMs !== null && cycle.helloMs <= CYCLE_MS && cycle.route === ROUTE &&
    cycle.cold && !cycle.stray && cycle.errors.length === 0 && Boolean(cycle.close)
}

function measureSoak(soak) {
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

const SUBAGENT_EVENTS = ['subagent.spawn_requested', 'subagent.start', 'subagent.thinking',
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

const isLive = record => record.status === 'queued' || record.status === 'running'
const isKnownEnd = record => !isLive(record) && record.status !== 'unknown'
// Depth 0 is a direct child of the chat, whatever its parent_id says.
const isNested = record => Boolean(record.parentId) && record.depth !== 0
const ownsPane = record => !isNested(record) || record.promoted

function newHerd() {
  return { records: [], retired: [], listOkAt: null, listError: null }
}

function newRecord(id, now) {
  return { id, parentId: null, depth: null, promoted: false, goal: '', model: null, delegationId: null, taskIndex: null,
    status: 'queued', startedAt: null, endedAt: null, durationMs: null, seenAt: now, listed: false, misses: 0,
    tool: null, toolPreview: null, toolAt: null, toolCount: null, activity: [], summary: null,
    text: '', textAt: null, textCut: false, textOk: null, dismissed: false }
}

/** One gateway frame, reduced to the fields the panel uses. Null when it is not a subagent frame. */
function readEvent(type, payload) {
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
function readRows(reply) {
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

function applyEvent(herd, fact, now) {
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
function applyList(herd, { rows, delegations, requestedAt }, now, missLimit = 2) {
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
function listFailed(herd, error) {
  return { ...herd, listError: error }
}

/** An unchanged reply is relayed without its text. */
function applyTail(herd, id, reply, now) {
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

function applySeed(herd, seeds) {
  let next = herd
  for (const seed of seeds) {
    const known = next.records.find(record => record.id === seed.id)
    if (next.retired.includes(seed.id)) continue
    if (!known || (isKnownEnd(seed) && !isKnownEnd(known))) next = put(next, seed)
    else if (seed.dismissed && !known.dismissed && !isLive(known)) next = put(next, { ...known, dismissed: true })
  }
  return next
}

function dismiss(herd, id) {
  const record = herd.records.find(other => other.id === id)
  return !record || isLive(record) || record.dismissed ? herd : put(herd, { ...record, dismissed: true })
}

/** Running children with a pane of their own, or that would get one. */
function liveCount(herd) {
  return herd.records.filter(record => isLive(record) &&
    (ownsPane(record) || !herd.records.some(other => other.id === record.parentId))).length
}

function layout(herd, now) {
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

function columnsFor(count, width) {
  return Math.max(1, Math.min(Math.ceil(Math.sqrt(count)), Math.floor(width / 320)) || 1)
}

function duration(ms) {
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
function plainTail(text) {
  return text.replace(/^\d{2}:\d{2}:\d{2} (?=\w+ *\|)/gm, '')
}

/** What one pane may say. When the link is down, `now` is the moment of last contact, so nothing runs on. */
function paneView(record, now, linked) {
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

function linkState({ contactAt, gone }, now) {
  if (gone) return 'closed'
  if (contactAt === null) return 'waiting'
  return now - contactAt > HEARTBEAT_TTL_MS ? 'silent' : 'live'
}

const PROBLEMS = {
  session: 'That chat has no live session yet.',
  owner: 'That chat belongs to another profile or connection, which the panel cannot read.',
  profile: 'The main window has switched profile or connection. Switch back to update this panel.'
}

function panelNotice(link, herd, problem, now) {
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

function snapshotPanes(herd, now) {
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
function judgeControl(herd, request, chat) {
  const record = chat && request.chat === chat ? herd.records.find(other => other.id === request.id) : null
  if (!record) return { outcome: 'refused', reason: 'That subagent is not part of this chat.' }
  if (isKnownEnd(record) || record.status === 'unknown') return { outcome: 'finished' }
  if (record.status === 'queued') return { outcome: 'refused', reason: 'It has not started yet.' }
  return null
}

const cut = (text, cap = REASON_CAP) => text.length > cap ? text.slice(0, cap - 1) + '…' : text

/** What the gateway's answer to subagent.steer / subagent.interrupt means. The gateway says only
 *  status "queued" or "rejected" for a steer, and found true or false for a stop. */
function controlOutcome(action, id, reply) {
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
function controlFailure(error) {
  const message = typeof error === 'string' ? error : typeof error?.message === 'string' ? error.message : ''
  if (/timed out/i.test(message)) return { outcome: 'timeout' }
  const code = Number.isFinite(error?.code) ? ' (code ' + error.code + ')' : ''
  return { outcome: 'error', reason: cut((message || 'The call failed without a reason.') + code) }
}

/** The plain words for one answer. `lost` is the Herd window's own: the main window went quiet. */
function controlText(outcome, action, reason) {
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
function rememberRequest(seen, requestId, entry) {
  seen.delete(requestId)
  seen.set(requestId, entry)
  for (const old of seen.keys()) {
    if (seen.size <= REQUEST_CAP) break
    seen.delete(old)
  }
}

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
