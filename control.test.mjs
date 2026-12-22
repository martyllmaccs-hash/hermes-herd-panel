// Phase 2, pure part: the messages, the judging of a request, and the words for each answer.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptsMessage, applyEvent, applyList, controlFailure, controlOutcome, controlText, CONTROL_TIMEOUT_MS,
  CONTROL_WAIT_MS, envelope, judgeControl, newHerd, readEvent, readRows, STEER_CAP, STOP_ARM_MS
} from './logic.mjs'

const T = 1_700_000_000_000
const link = { opener: 'main-a', attempt: 'open-a', page: 'page-a' }
const open = { opener: 'main-a', attempt: 'open-a' }
const request = (extra = {}) => ({ page: 'page-a', requestId: 'r1', chat: 'stored-1', action: 'stop', id: 'c1', ...extra })

const running = (ids, now = T) => ids.reduce((herd, id) => applyEvent(herd,
  readEvent('subagent.start', { subagent_id: id, goal: 'Goal ' + id, status: 'running' }), now), newHerd())

test('the stop timing and the call timeout are what the brief and the slow server need', () => {
  assert.equal(STOP_ARM_MS, 4000)
  assert.ok(CONTROL_TIMEOUT_MS >= 30_000, 'the server can take well over 15 s')
  assert.ok(CONTROL_WAIT_MS > CONTROL_TIMEOUT_MS, 'the page waits a little longer than the main window')
})

// -- the relay ----------------------------------------------------------------

test('a control request is accepted only from the right page, with every field', () => {
  const stop = envelope(link, 'control', request())
  assert.equal(acceptsMessage(stop, 'main', open), true)
  assert.equal(acceptsMessage(envelope(link, 'control', request({ action: 'steer', text: 'use the cache' })), 'main', open), true)
  for (const change of [
    { requestId: '' }, { requestId: 7 }, { chat: undefined }, { id: '' }, { id: 3 }, { action: 'kill' }, { page: '' },
    { action: 'steer' }, { action: 'steer', text: '   ' }, { action: 'steer', text: 'x'.repeat(STEER_CAP + 1) },
    { opener: 'main-b' }, { attempt: 'old' }
  ]) assert.equal(acceptsMessage({ ...stop, ...change }, 'main', open), false, JSON.stringify(change))
  assert.equal(acceptsMessage(stop, 'page', link), false, 'a request is for the main window only')
})

test('an answer is accepted only by the page it is for, and only with a known outcome', () => {
  const answer = envelope(link, 'result', { page: 'page-a', requestId: 'r1', id: 'c1', action: 'stop', outcome: 'stopping' })
  assert.equal(acceptsMessage(answer, 'page', link), true)
  assert.equal(acceptsMessage({ ...answer, reason: 'because' }, 'page', link), true)
  for (const change of [
    { page: 'page-b' }, { opener: 'main-b' }, { attempt: 'old' }, { requestId: '' }, { id: '' }, { action: 'x' },
    { outcome: 'delivered' }, { outcome: undefined }, { reason: 4 }
  ]) assert.equal(acceptsMessage({ ...answer, ...change }, 'page', link), false, JSON.stringify(change))
  assert.equal(acceptsMessage(answer, 'main', open), false, 'an answer is for the page only')
})

// -- judging a request, before the gateway is asked -----------------------------

test('a running child of this chat goes through', () => {
  const herd = running(['c1', 'c2'])
  assert.equal(judgeControl(herd, request(), 'stored-1'), null)
  assert.equal(judgeControl(herd, request({ id: 'c2', action: 'steer', text: 'hi' }), 'stored-1'), null)
})

test('a child the chat does not have is refused, and so is a request about another chat', () => {
  const herd = running(['c1'])
  assert.deepEqual(judgeControl(herd, request({ id: 'zz' }), 'stored-1'),
    { outcome: 'refused', reason: 'That subagent is not part of this chat.' })
  assert.deepEqual(judgeControl(herd, request({ chat: 'stored-2' }), 'stored-1'),
    { outcome: 'refused', reason: 'That subagent is not part of this chat.' })
  assert.equal(judgeControl(herd, request(), null)?.outcome, 'refused', 'a panel without a chat controls nothing')
})

test('a child that is already over reads as finished and is not asked about', () => {
  let herd = running(['c1', 'c2'])
  herd = applyEvent(herd, readEvent('subagent.complete', { subagent_id: 'c1', status: 'completed' }), T + 1)
  herd = applyEvent(herd, readEvent('subagent.complete', { subagent_id: 'c2', status: 'interrupted' }), T + 1)
  for (const action of ['stop', 'steer']) {
    assert.deepEqual(judgeControl(herd, request({ id: 'c1', action, text: 'x' }), 'stored-1'), { outcome: 'finished' })
    assert.deepEqual(judgeControl(herd, request({ id: 'c2', action, text: 'x' }), 'stored-1'), { outcome: 'finished' })
  }
})

test('a child that has not started yet is refused, because the gateway has no agent to reach', () => {
  const herd = applyEvent(newHerd(), readEvent('subagent.spawn_requested', { subagent_id: 'q1', goal: 'Later' }), T)
  assert.equal(herd.records[0].status, 'queued')
  assert.deepEqual(judgeControl(herd, request({ id: 'q1' }), 'stored-1'),
    { outcome: 'refused', reason: 'It has not started yet.' })
})

// -- the gateway's answers ------------------------------------------------------

test('steer: only status "queued" counts as accepted', () => {
  assert.deepEqual(controlOutcome('steer', 'c1', { status: 'queued', subagent_id: 'c1', text: 'hi' }), { outcome: 'queued' })
  assert.deepEqual(controlOutcome('steer', 'c1', { status: 'rejected', subagent_id: 'c1', text: 'hi' }), { outcome: 'rejected' })
  for (const odd of [null, undefined, {}, 'queued', { status: 'delivered' }, { status: 'QUEUED' }]) {
    assert.equal(controlOutcome('steer', 'c1', odd).outcome, 'error', JSON.stringify(odd))
  }
})

test('stop: found true is a request taken, found false is already finished, nothing else is believed', () => {
  assert.deepEqual(controlOutcome('stop', 'c1', { found: true, subagent_id: 'c1' }), { outcome: 'stopping' })
  assert.deepEqual(controlOutcome('stop', 'c1', { found: false, subagent_id: 'c1' }), { outcome: 'finished' })
  for (const odd of [null, undefined, {}, { found: 'yes' }, { found: 1 }, { found: null }]) {
    assert.equal(controlOutcome('stop', 'c1', odd).outcome, 'error', JSON.stringify(odd))
  }
})

test('an answer that names another child is never taken as an answer for this one', () => {
  assert.equal(controlOutcome('stop', 'c1', { found: true, subagent_id: 'c2' }).outcome, 'error')
  assert.equal(controlOutcome('steer', 'c1', { status: 'queued', subagent_id: 'c2' }).outcome, 'error')
  assert.match(controlOutcome('stop', 'c1', { found: true, subagent_id: 'c2' }).reason, /another subagent/)
})

test('failures: a timeout is its own outcome, any other failure keeps the gateway\'s own words', () => {
  assert.deepEqual(controlFailure(new Error('request timed out after 30s: subagent.steer')), { outcome: 'timeout' })
  assert.deepEqual(controlFailure(new Error('session not found or not owned by this transport')),
    { outcome: 'error', reason: 'session not found or not owned by this transport' })
  assert.deepEqual(controlFailure({ code: 4002, message: 'text is required' }),
    { outcome: 'error', reason: 'text is required (code 4002)' })
  assert.equal(controlFailure('plain string').reason, 'plain string')
  assert.equal(controlFailure(undefined).outcome, 'error')
  assert.ok(controlFailure(new Error('x'.repeat(5000))).reason.length <= 500)
})

// -- words ----------------------------------------------------------------------

test('the words never claim more than the gateway said', () => {
  assert.equal(controlText('queued', 'steer'), 'Queued, lands after its current tool call')
  assert.equal(controlText('finished', 'stop'), 'Already finished')
  assert.equal(controlText('finished', 'steer'), 'Already finished')
  assert.equal(controlText('timeout', 'steer'), 'No answer yet. It may still have arrived.')
  assert.equal(controlText('timeout', 'stop'), 'No answer yet. It may still have arrived.')
  assert.match(controlText('lost', 'steer'), /Lost contact with the main window\. It may still have arrived/)
  assert.match(controlText('rejected', 'steer'), /^Not accepted\. The gateway gave no reason/)
  assert.equal(controlText('error', 'stop', 'session not found'), 'Not accepted: session not found')
  assert.equal(controlText('refused', 'stop', 'It has not started yet.'), 'Not accepted: It has not started yet.')
  assert.match(controlText('stopping', 'stop'), /^Stop requested/)
  for (const outcome of ['queued', 'stopping', 'finished', 'rejected', 'error', 'timeout', 'lost', 'refused']) {
    assert.doesNotMatch(controlText(outcome, 'steer', 'r'), /deliver/i)
    assert.doesNotMatch(controlText(outcome, 'stop', 'r'), /interrupted/i, 'only the gateway\'s finish event may say that')
  }
})
