import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptsMessage, applyEvent, applyList, applySeed, applyTail, claimsOffer, columnsFor, dismiss, duration, envelope,
  plainTail,
  layout, linkState, listFailed, liveCount, newHerd, paneView, panelNotice, QUEUED_GRACE_MS, readEvent, readRows,
  RECORD_CAP, SHRINK_MS, snapshotPanes, STALE_MS, TEXT_CAP
} from './logic.mjs'

const T = 1_700_000_000_000
const event = (herd, type, payload, now) => applyEvent(herd, readEvent('subagent.' + type, payload), now)
const row = (id, extra = {}) => ({ subagent_id: id, parent_id: null, depth: 0, goal: 'Goal ' + id, delegation_id: 'd1',
  model: 'm', started_at: T / 1000, status: 'running', tool_count: 0, last_tool: null, accepting_steer: true, ...extra })
const list = (herd, rows, now, extra = {}) =>
  applyList(herd, { ...readRows({ subagents: rows, delegations: extra.delegations ?? [] }), requestedAt: extra.requestedAt ?? now }, now, extra.missLimit)
const ids = records => records.map(record => record.id)
const only = herd => herd.records[0]

// -- grid ---------------------------------------------------------------------

test('grid matches the brief for 1 to 10 panes in a wide window', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => columnsFor(n, 2000)), [1, 2, 2, 2, 3, 3, 3, 3, 3, 4])
})

test('grid gives up columns before panes get narrower than 320 px, and never reaches zero', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => columnsFor(n, 420)), Array(10).fill(1))
  assert.deepEqual([1, 2, 5, 10].map(n => columnsFor(n, 640)), [1, 2, 2, 2])
  assert.deepEqual([4, 5, 10].map(n => columnsFor(n, 1279)), [2, 3, 3])
  assert.equal(columnsFor(10, 1280), 4)
  assert.equal(columnsFor(10, 100), 1)
  assert.equal(columnsFor(0, 1000), 1)
  assert.equal(columnsFor(4, NaN), 1)
})

// -- order --------------------------------------------------------------------

test('panes keep start order whatever order later news arrives in', () => {
  let herd = newHerd()
  for (const id of ['a', 'b', 'c']) herd = event(herd, 'start', { subagent_id: id, goal: id, status: 'running' }, T)
  herd = event(herd, 'tool', { subagent_id: 'c', tool_name: 'terminal' }, T + 10)
  herd = list(herd, [row('c'), row('d', { started_at: T / 1000 - 50 }), row('a'), row('b')], T + 20)
  assert.deepEqual(ids(layout(herd, T + 20).panes), ['a', 'b', 'c', 'd'])
  herd = event(herd, 'complete', { subagent_id: 'b', status: 'completed', summary: 'ok' }, T + 30)
  assert.deepEqual(ids(layout(herd, T + 30).panes), ['a', 'b', 'c', 'd'])
})

test('children first seen in one list are ordered by start time', () => {
  const herd = list(newHerd(), [row('late', { started_at: T / 1000 + 9 }), row('early')], T)
  assert.deepEqual(ids(herd.records), ['early', 'late'])
})

// -- events and rows ----------------------------------------------------------

test('an event before its list row and a list row before its event make one pane', () => {
  let herd = event(newHerd(), 'start', { subagent_id: 'a', goal: 'Goal a' }, T + 700)
  assert.equal(only(herd).startedAt, T + 700)
  herd = list(herd, [row('a', { model: 'opus', last_tool: 'read_file' })], T + 900)
  assert.equal(herd.records.length, 1)
  assert.equal(only(herd).startedAt, T, 'the backend start time replaces the receipt time')
  assert.equal(only(herd).model, 'opus')
  assert.equal(only(herd).tool, 'read_file')

  herd = event(list(newHerd(), [row('b')], T), 'start', { subagent_id: 'b', goal: 'Goal b' }, T + 5)
  assert.equal(herd.records.length, 1)
  assert.equal(only(herd).startedAt, T)
})

test('missing fields are tolerated and an unknown start time is not invented', () => {
  const herd = list(newHerd(), [{ subagent_id: 'a' }, { goal: 'no id' }, null, 7], T)
  assert.deepEqual(ids(herd.records), ['a'])
  assert.equal(only(herd).startedAt, null)
  const view = paneView(only(herd), T, true)
  assert.equal(view.elapsed, null)
  assert.equal(view.goal, 'No goal given')
  assert.equal(view.model, null)
  assert.equal(readEvent('subagent.start', null), null)
  assert.equal(readEvent('subagent.text', { subagent_id: 'a' }), null)
  assert.equal(readRows({}), null)
})

test('duplicate and late events do not change a finished child', () => {
  let herd = event(newHerd(), 'start', { subagent_id: 'a', goal: 'x' }, T)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed', summary: 'first', duration_seconds: 4.2 }, T + 5000)
  const done = herd
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'failed', summary: 'second' }, T + 6000)
  herd = event(herd, 'thinking', { subagent_id: 'a', text: 'late' }, T + 6000)
  herd = event(herd, 'start', { subagent_id: 'a' }, T + 6000)
  assert.equal(herd, done)
  herd = list(herd, [row('a')], T + 7000)
  assert.equal(only(herd).status, 'completed')
  assert.equal(only(herd).summary, 'first')
  assert.equal(only(herd).durationMs, 4200)
})

test('a duplicate start does not restart the clock and running never goes back to queued', () => {
  let herd = event(newHerd(), 'spawn_requested', { subagent_id: 'a', goal: 'x' }, T)
  assert.equal(only(herd).status, 'queued')
  assert.equal(only(herd).startedAt, null)
  herd = event(herd, 'start', { subagent_id: 'a' }, T + 1000)
  herd = event(herd, 'start', { subagent_id: 'a' }, T + 9000)
  herd = event(herd, 'spawn_requested', { subagent_id: 'a' }, T + 9500)
  assert.equal(only(herd).status, 'running')
  assert.equal(only(herd).startedAt, T + 1000)
})

test('progress alone never opens a pane, so a stray late frame cannot invent a running child', () => {
  for (const type of ['progress', 'thinking', 'tool']) {
    assert.equal(event(newHerd(), type, { subagent_id: 'ghost', text: 'x', tool_name: 't' }, T).records.length, 0)
  }
})

test('a finish whose start was missed still shows its result', () => {
  const herd = event(newHerd(), 'complete', { subagent_id: 'a', goal: 'x', status: 'completed', summary: 'ok' }, T)
  assert.equal(only(herd).status, 'completed')
  assert.equal(only(herd).durationMs, null)
})

test('events without an id match only when exactly one running child fits', () => {
  const two = [row('a', { goal: 'same' }), row('b', { goal: 'same' }), row('c', { goal: 'other' })]
  let herd = list(newHerd(), two, T)
  const ambiguous = event(herd, 'complete', { goal: 'same', status: 'completed' }, T + 1)
  assert.equal(ambiguous, herd)
  herd = event(herd, 'complete', { goal: 'other', status: 'completed' }, T + 1)
  assert.equal(herd.records.find(record => record.id === 'c').status, 'completed')
  assert.equal(event(newHerd(), 'start', { goal: 'x' }, T).records.length, 0)
})

test('finish statuses map to done, failed and interrupted, and an unclear one is unknown', () => {
  const end = status => only(event(newHerd(), 'complete', { subagent_id: 'a', status }, T)).status
  assert.deepEqual(['completed', 'failed', 'error', 'timeout', 'interrupted', 'cancelled', 'canceled'].map(end),
    ['completed', 'failed', 'failed', 'failed', 'interrupted', 'interrupted', 'interrupted'])
  assert.deepEqual([undefined, 'running', 'constructor'].map(end), ['unknown', 'unknown', 'unknown'])
  const late = only(event(newHerd(), 'complete', { subagent_id: 'a', status: 'timeout', duration_seconds: 612.3 }, T))
  assert.equal(late.summary, 'Timed out after 612s')
})

test('the tool line follows events, and an older list answer cannot overwrite it', () => {
  let herd = list(newHerd(), [row('a', { last_tool: 'read_file' })], T)
  herd = event(herd, 'tool', { subagent_id: 'a', tool_name: 'web_search', tool_preview: 'hermes  docs' }, T + 500)
  assert.equal(paneView(only(herd), T + 500, true).tool, 'Web Search("hermes docs")')
  herd = list(herd, [row('a', { last_tool: 'read_file' })], T + 900, { requestedAt: T + 400 })
  assert.equal(only(herd).tool, 'web_search')
  herd = list(herd, [row('a', { last_tool: 'terminal' })], T + 6000)
  assert.equal(paneView(only(herd), T + 6000, true).tool, 'Terminal')
})

// -- vanished, failed calls, staleness ----------------------------------------

test('a child that leaves the list without a finish event ends as unknown, after two lists agree', () => {
  let herd = list(newHerd(), [row('a')], T)
  herd = list(herd, [], T + 5000)
  assert.equal(only(herd).status, 'running')
  herd = list(herd, [], T + 10_000)
  assert.equal(only(herd).status, 'unknown')
  const view = paneView(only(herd), T + 10_000, true)
  assert.equal(view.label, 'Ended, result unknown')
  assert.deepEqual(ids(layout(herd, T + 10_000 + 10 * SHRINK_MS).panes), ['a'], 'it stays until dismissed')
})

test('a real finish that arrives after the child vanished replaces unknown', () => {
  let herd = list(list(list(newHerd(), [row('a')], T), [], T + 5000), [], T + 10_000)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed', summary: 'late' }, T + 11_000)
  assert.equal(only(herd).status, 'completed')
  assert.equal(only(herd).endedAt, T + 11_000)
})

test('a vanished child that is listed again is running again, in its old place', () => {
  let herd = list(newHerd(), [row('a'), row('b')], T)
  herd = list(list(herd, [row('b')], T + 5000), [row('b')], T + 10_000)
  herd = list(herd, [row('a'), row('b')], T + 15_000)
  assert.deepEqual(herd.records.map(record => [record.id, record.status]), [['a', 'running'], ['b', 'running']])
})

test('a list asked for before a child started says nothing about that child', () => {
  let herd = event(newHerd(), 'start', { subagent_id: 'a' }, T + 100)
  herd = list(herd, [], T + 200, { requestedAt: T, missLimit: 1 })
  assert.equal(only(herd).status, 'running')
  assert.equal(only(herd).misses, 0)
})

test('a queued child the list has never shown is given longer before it is written off', () => {
  let herd = event(newHerd(), 'spawn_requested', { subagent_id: 'a' }, T)
  for (let at = T + 5000; at < T + QUEUED_GRACE_MS; at += 5000) herd = list(herd, [], at)
  assert.equal(only(herd).status, 'queued')
  herd = list(herd, [], T + QUEUED_GRACE_MS + 5000)
  assert.equal(only(herd).status, 'unknown')
})

test('failed and timed-out list calls keep every pane and only make it stale', () => {
  let herd = list(newHerd(), [row('a'), row('b')], T)
  const before = herd.records
  for (let i = 1; i <= 50; i++) herd = listFailed(herd, 'timed out', T + i * 5000)
  assert.equal(herd.records, before)
  assert.equal(liveCount(herd), 2)
  const view = paneView(only(herd), T + STALE_MS + 1, true)
  assert.equal(view.label, 'Running when last seen')
  assert.equal(view.quiet, 'No news for 12s')
  assert.match(panelNotice('live', herd, null, T + 250_000), /not answering.*last known state/)
  herd = list(herd, [row('a'), row('b')], T + 300_000)
  assert.equal(paneView(only(herd), T + 300_000, true).label, 'Running')
  assert.equal(panelNotice('live', herd, null, T + 300_000), null)
})

test('one failed call inside the normal gap raises no alarm', () => {
  const herd = listFailed(list(newHerd(), [row('a')], T), 'timed out', T + 9000)
  assert.equal(panelNotice('live', herd, null, T + 9000), null)
  assert.equal(paneView(only(herd), T + 9000, true).label, 'Running')
})

test('timers slowed to once a minute look stale, never finished, and time does not run on', () => {
  const herd = list(newHerd(), [row('a')], T + 60_000)
  const view = paneView(only(herd), T + 120_000, true)
  assert.equal(view.label, 'Running when last seen')
  assert.equal(view.elapsed, '1m 00s')
  assert.deepEqual(ids(layout(herd, T + 120_000).panes), ['a'])
})

test('a durable failure in the list explains a vanished child but does not open old failures', () => {
  const failure = { delegation_id: 'd1', task_index: 0, status: 'error', goal: 'Goal a', error: 'boom', completed_at: T / 1000 + 4 }
  let herd = list(newHerd(), [row('a')], T)
  herd = list(herd, [row('a')], T + 5000, { delegations: [failure] })
  assert.equal(only(herd).status, 'running', 'a listed child is alive')
  herd = list(herd, [], T + 10_000, { delegations: [failure, { ...failure, delegation_id: 'old', goal: 'Old' }] })
  assert.equal(herd.records.length, 1)
  assert.equal(only(herd).status, 'failed')
  assert.equal(only(herd).summary, 'boom')
})

// -- finish, shrink, dismiss --------------------------------------------------

test('a success shows for 30 s by timestamp and then becomes a chip', () => {
  let herd = list(newHerd(), [row('a'), row('b')], T)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed', summary: 'ok' }, T + 1000)
  assert.deepEqual(ids(layout(herd, T + 1000 + SHRINK_MS - 1).panes), ['a', 'b'])
  // No ticks in between: one late look is enough.
  const later = layout(herd, T + 1000 + SHRINK_MS)
  assert.deepEqual([ids(later.panes), ids(later.chips)], [['b'], ['a']])
})

test('failed and interrupted panes stay until dismissed, and only ended panes can be dismissed', () => {
  let herd = list(newHerd(), [row('a'), row('b'), row('c')], T)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'failed', summary: 'no' }, T)
  herd = event(herd, 'complete', { subagent_id: 'b', status: 'interrupted' }, T)
  assert.deepEqual(ids(layout(herd, T + 9_999_999).panes), ['a', 'b', 'c'])
  herd = dismiss(dismiss(herd, 'a'), 'c')
  const view = layout(herd, T + 9_999_999)
  assert.deepEqual([ids(view.panes), ids(view.chips)], [['b', 'c'], ['a']])
})

test('old finished children are dropped past the cap, live ones never, and dropped ones stay gone', () => {
  let herd = newHerd()
  for (let i = 0; i < RECORD_CAP + 10; i++) {
    herd = event(herd, 'complete', { subagent_id: 'x' + i, status: 'completed' }, T + i)
  }
  assert.equal(herd.records.length, RECORD_CAP)
  assert.equal(event(herd, 'start', { subagent_id: 'x0' }, T).records.length, RECORD_CAP)
  let busy = newHerd()
  for (let i = 0; i < RECORD_CAP + 10; i++) busy = event(busy, 'start', { subagent_id: 'y' + i }, T)
  assert.equal(busy.records.length, RECORD_CAP + 10)
})

// -- nested children ----------------------------------------------------------

test('nested children are counted on their parent and get no pane', () => {
  let herd = list(newHerd(), [row('p'), row('n1', { parent_id: 'p', depth: 1 }), row('n2', { parent_id: 'n1', depth: 2 })], T)
  let view = layout(herd, T)
  assert.deepEqual(ids(view.panes), ['p'])
  assert.equal(view.nested.get('p'), 2)
  assert.equal(liveCount(herd), 1)
  herd = event(herd, 'complete', { subagent_id: 'p', status: 'completed' }, T)
  view = layout(herd, T + SHRINK_MS * 2)
  assert.deepEqual(ids(view.panes), ['p'], 'a parent does not shrink while its own children run')
  herd = event(event(herd, 'complete', { subagent_id: 'n1', status: 'completed' }, T), 'complete', { subagent_id: 'n2', status: 'completed' }, T)
  assert.deepEqual(ids(layout(herd, T + SHRINK_MS * 2).chips), ['p'])
})

test('a running nested child whose parent is unknown gets its own pane instead of being hidden', () => {
  let herd = event(newHerd(), 'start', { subagent_id: 'n', parent_id: 'gone', depth: 1 }, T)
  assert.equal(layout(herd, T).panes.length, 0, 'the parent may simply not be listed yet')
  herd = list(herd, [row('n', { parent_id: 'gone', depth: 1 })], T + 100)
  assert.deepEqual(ids(layout(herd, T + 100).panes), ['n'])
})

// -- live text ----------------------------------------------------------------

test('live text is capped, survives an unavailable reply, and is not fetched news when missing', () => {
  let herd = list(newHerd(), [row('a')], T)
  herd = applyTail(herd, 'a', { available: true, text: 'x'.repeat(TEXT_CAP) + 'END', truncated: false }, T + 2000)
  assert.equal(only(herd).text.length, TEXT_CAP)
  assert.ok(only(herd).text.endsWith('END'))
  assert.equal(only(herd).textCut, true)
  herd = applyTail(herd, 'a', { available: false, text: '', truncated: false }, T + 4000)
  assert.ok(only(herd).text.endsWith('END'))
  assert.equal(only(herd).seenAt, T + 2000)
  assert.match(paneView(only(herd), T + 4000, true).note, /Live text unavailable/)
  const same = applyTail(herd, 'a', { available: true, truncated: true }, T + 6000)
  assert.ok(only(same).text.endsWith('END'), 'an unchanged reply travels without its text')
  assert.equal(only(same).seenAt, T + 6000)
})

test('a tail for an unknown or ended child is ignored', () => {
  let herd = list(newHerd(), [row('a')], T)
  assert.equal(applyTail(herd, 'zzz', { available: true, text: 'x' }, T), herd)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed', summary: 'ok' }, T)
  assert.equal(applyTail(herd, 'a', { available: true, text: 'x' }, T), herd)
})

test('without live text the pane falls back to tool and progress lines, not to thinking noise', () => {
  let herd = event(newHerd(), 'start', { subagent_id: 'a' }, T)
  assert.equal(paneView(only(herd), T, true).body, 'Waiting for the first activity.')
  herd = event(herd, 'thinking', { subagent_id: 'a', text: '(°□°) pondering...' }, T)
  herd = event(herd, 'tool', { subagent_id: 'a', tool_name: 'read_file', tool_preview: 'a.txt' }, T)
  herd = event(herd, 'progress', { subagent_id: 'a', text: 'reading' }, T)
  herd = event(herd, 'progress', { subagent_id: 'a', text: 'reading' }, T)
  assert.equal(paneView(only(herd), T, true).body, 'Read File("a.txt")\nreading')
  for (let i = 0; i < 200; i++) herd = event(herd, 'progress', { subagent_id: 'a', text: 'line ' + i + 'x'.repeat(900) }, T)
  assert.ok(paneView(only(herd), T, true).body.length < 8000)
})

// -- main window loss and return ----------------------------------------------

test('link state tells closed, silent, waiting and live apart', () => {
  assert.equal(linkState({ contactAt: null, gone: false }, T), 'waiting')
  assert.equal(linkState({ contactAt: T, gone: false }, T + 5000), 'live')
  assert.equal(linkState({ contactAt: T, gone: false }, T + 5001), 'silent')
  assert.equal(linkState({ contactAt: T, gone: true }, T), 'closed')
  assert.match(panelNotice('closed', newHerd(), null, T), /Main window closed/)
  assert.match(panelNotice('silent', newHerd(), null, T), /not responding/)
  assert.match(panelNotice('live', newHerd(), 'profile', T), /profile/)
})

test('panes freeze as last seen while the main window is gone', () => {
  const herd = list(newHerd(), [row('a')], T + 65_000)
  const view = paneView(only(herd), T + 65_000, false)
  assert.equal(view.label, 'Running when last seen')
  assert.equal(view.elapsed, '1m 05s')
  assert.equal(view.moving, false)
})

test('a reloaded main window with an empty memory does not wipe results, and a missed finish is unknown', () => {
  let herd = list(newHerd(), [row('a'), row('b')], T)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed', summary: 'kept' }, T + 1000)
  herd = applySeed(herd, [])
  herd = list(list(herd, [], T + 40_000), [], T + 45_000)
  assert.deepEqual(herd.records.map(record => [record.id, record.status, record.summary]),
    [['a', 'completed', 'kept'], ['b', 'unknown', null]])
})

test('a reopened panel is seeded with results and dismissals it missed', () => {
  let main = list(newHerd(), [row('a'), row('b'), row('c')], T)
  main = dismiss(event(main, 'complete', { subagent_id: 'a', status: 'failed', summary: 'no' }, T), 'a')
  main = event(main, 'complete', { subagent_id: 'b', status: 'completed', summary: 'yes' }, T)
  const fresh = applySeed(newHerd(), main.records)
  assert.deepEqual(fresh.records, main.records)
  const behind = applySeed(list(newHerd(), [row('b')], T), main.records)
  assert.equal(only(behind).status, 'completed')
  assert.equal(applySeed(fresh, list(newHerd(), [row('b')], T).records).records[1].status, 'completed', 'a seed cannot undo a finish')
})

// -- messages -----------------------------------------------------------------

const link = { opener: 'main-a', attempt: 'open-a', page: 'page-a' }
const toPage = {
  welcome: {}, gone: {}, seed: { records: [{ id: 'a' }] }, event: { fact: { id: 'a', kind: 'start' } },
  list: { rows: [], delegations: [], requestedAt: T }, tail: { id: 'a', available: true, text: 'x' }
}

test('every data message is refused from the wrong window, an old attempt, or another page', () => {
  for (const [type, fields] of Object.entries(toPage)) {
    const message = envelope(link, type, { page: link.page, ...fields })
    assert.equal(acceptsMessage(message, 'page', link), true, type)
    for (const change of [{ opener: 'main-b' }, { attempt: 'open-old' }, { page: 'page-b' }, { channel: 'x' }]) {
      assert.equal(acceptsMessage({ ...message, ...change }, 'page', link), false, type + ' ' + JSON.stringify(change))
    }
    assert.equal(acceptsMessage(message, 'main', link), false, type + ' is not for the main window')
  }
})

test('malformed data messages are refused', () => {
  const ok = (type, fields) => acceptsMessage(envelope(link, type, { page: link.page, ...fields }), 'page', link)
  assert.equal(ok('list', { rows: 'x' }), false)
  assert.equal(ok('list', { rows: [], delegations: [] }), false)
  assert.equal(ok('list', { error: 'timed out' }), true)
  assert.equal(ok('seed', { records: [{ goal: 'no id' }] }), false)
  assert.equal(ok('event', { fact: null }), false)
  assert.equal(ok('tail', { id: 3, available: true }), false)
  assert.equal(ok('tail', { id: 'a', available: true, text: 4 }), false)
  const toMain = (type, fields) => acceptsMessage(envelope(link, type, { page: link.page, ...fields }), 'main', link)
  assert.equal(toMain('dismiss', { id: 'a' }), true)
  assert.equal(toMain('dismiss', {}), false)
  assert.equal(toMain('snapshot', { panes: [] }), true)
  assert.equal(toMain('snapshot', {}), false)
})

test('a page that reloads recognises its own earlier invite, and nobody else\'s', () => {
  assert.equal(claimsOffer({ opener: 'main-a', attempt: 'open-a' }, link), true)
  assert.equal(claimsOffer({ opener: 'main-b', attempt: 'open-a' }, link), false)
  for (const saved of [null, 1, {}, { opener: 'main-a' }]) assert.equal(claimsOffer(saved, link), false)
})

// -- small things -------------------------------------------------------------

test('durations read naturally and never go negative', () => {
  assert.deepEqual([-5, 0, 59_999, 60_000, 3_725_000].map(duration), ['0s', '0s', '59s', '1m 00s', '1h 02m'])
})

test('the snapshot holds ids, status, text length and timestamps, but no live text', () => {
  let herd = applyTail(list(newHerd(), [row('a')], T), 'a', { available: true, text: 'secret' }, T + 1)
  herd = event(herd, 'complete', { subagent_id: 'a', status: 'completed' }, T + 2)
  const [pane] = snapshotPanes(herd, T + 2 + SHRINK_MS)
  assert.deepEqual(pane, { id: 'a', goal: 'Goal a', status: 'completed', place: 'chip', nested: 0, textLength: 6,
    startedAt: T, endedAt: T + 2, seenAt: T + 2, textAt: T + 1 })
  assert.ok(!JSON.stringify(pane).includes('secret'))
})

test('live text drops the server clock at the start of a line and nothing else', () => {
  assert.equal(plainTail('02:32:59 assistant| The Sun\n02:32:59 tool     | \u2192 terminal(sleep 15)\n'),
    'assistant| The Sun\ntool     | \u2192 terminal(sleep 15)\n')
  assert.equal(plainTail('low tide at 02:32:59 today\n02:32:59 is a time\nless than'), 'low tide at 02:32:59 today\n02:32:59 is a time\nless than')
  let herd = applyEvent(newHerd(), readEvent('subagent.start', { subagent_id: 'a', goal: 'g' }), 1000)
  herd = applyTail(herd, 'a', { available: true, text: '02:32:59 think    | hm' }, 2000)
  assert.equal(paneView(herd.records[0], 2000, true).body, 'think    | hm')
})

test('text that has fallen behind other news says so', () => {
  let herd = list(newHerd(), [row('a')], T)
  herd = applyTail(herd, 'a', { available: true, text: 'old', truncated: true }, T + 1000)
  assert.equal(paneView(only(herd), T + 5000, true).note, 'Showing the end of the text')
  herd = list(herd, [row('a')], T + 21_000)
  assert.equal(paneView(only(herd), T + 21_000, true).note, 'Text is 20s behind')
  assert.equal(paneView(only(herd), T + 21_000, true).quiet, null)
  assert.equal(paneView(only(herd), T + 60_000, true).note, 'Showing the end of the text', 'no news at all is already said once')
})

test('a silent list is not called old news while events keep the panes current', () => {
  let herd = listFailed(list(newHerd(), [row('a')], T), 'timed out')
  assert.match(panelNotice('live', herd, null, T + 60_000), /Showing the last known state from 1m 00s ago/)
  herd = event(herd, 'tool', { subagent_id: 'a', tool_name: 'terminal' }, T + 59_000)
  assert.equal(panelNotice('live', herd, null, T + 60_000), 'The server is slow. Status is current, but live text may be behind.')
})
