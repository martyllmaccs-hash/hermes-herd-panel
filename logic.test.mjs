import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptsMessage, CYCLE_MS, cycleResult, envelope, measureSoak, newCycle,
  LAUNCH, pendingOpen, recordHello, ROUTE, windowRole
} from './logic.mjs'

const main = { opener: 'main-a', attempt: 'open-a' }
const page = { ...main, page: 'page-a' }
const hello = {
  page: page.page, route: ROUTE, round: 0, bornAt: 1001,
  initialRoute: '/', stray: false, errors: []
}

test('relay filters channel, version, opener, attempt, direction and target', () => {
  const tick = envelope(page, 'tick', { page: page.page, seq: 2 })
  assert.equal(acceptsMessage(tick, 'page', page), true)
  for (const change of [
    { channel: 'other' }, { version: 2 }, { opener: 'main-b' }, { attempt: 'old' },
    { page: 'page-b' }, { seq: 0 }, { type: 'ack' }
  ]) assert.equal(acceptsMessage({ ...tick, ...change }, 'page', page), false)
  assert.equal(acceptsMessage(envelope(main, 'hello', hello), 'main', main), true)
  assert.equal(acceptsMessage(envelope(main, 'hello', { ...hello, errors: [42] }), 'main', main), false)
  assert.equal(acceptsMessage(envelope(main, 'offer', { openedAt: 1000, round: 0 }), 'main', main), false)
})

test('window roles match the P1 native URL, including exclusion of peers and scoped watch windows', () => {
  assert.equal(windowRole('', 'file:'), 'main')
  assert.equal(windowRole('?profile=work', 'file:'), 'main')
  assert.equal(windowRole('?win=secondary&watch=1&connectionId=', 'file:'), 'watch')
  for (const search of [
    '?peer=1', '?profileWindow=1', '?win=hud', '?win=secondary&connectionId=',
    '?win=secondary&watch=1&profile=default&connectionId=', '?win=secondary&watch=1&connectionId=remote'
  ]) assert.equal(windowRole(search, 'file:'), 'other')
  assert.equal(windowRole('', 'https:'), 'other')
})

test('pending open admits the Herd route and a fresh unscoped draft only during a live invite', () => {
  const request = { openedAt: 1000 }
  const fallback = { role: 'watch', path: '/', marked: false, bornAt: 1001, activeSessionId: null }
  assert.equal(pendingOpen(fallback, request, 1200), true)
  assert.equal(pendingOpen({ ...fallback, role: 'main', marked: true }, request, 1200), false)
  assert.equal(pendingOpen({ ...fallback, path: '/other' }, request, 1200), false)
  assert.equal(pendingOpen({ ...fallback, activeSessionId: 'chat' }, request, 1200), false)
  assert.equal(pendingOpen({ ...fallback, bornAt: 999 }, request, 1200), false)
  assert.equal(pendingOpen({ ...fallback, bornAt: 999, marked: true }, request, 1200), true)
  assert.equal(pendingOpen({ ...fallback, bornAt: 999, path: ROUTE }, request, 1200), true)
  assert.equal(pendingOpen({ ...fallback, bornAt: 999, path: LAUNCH }, request, 1200), true)
  assert.equal(pendingOpen({ ...fallback, role: 'main', path: LAUNCH }, request, 1200), false)
  assert.equal(pendingOpen(fallback, request, 1001 + CYCLE_MS), false)
})

test('the page is not on the launch path, where the host has already settled on a chat', () => {
  assert.equal(LAUNCH, '/herd-panel')
  assert.notEqual(ROUTE, LAUNCH)
})

test('cycle preserves first timing and route, requires a new page and a close, and aggregates diagnostics', () => {
  const cycle = newCycle(1000, 1)
  assert.equal(cycleResult(cycle), false)
  recordHello(cycle, hello, 1260, new Set())
  assert.equal(cycle.helloMs, 260)
  assert.equal(cycle.route, ROUTE)
  assert.equal(cycle.initialRoute, '/')
  assert.equal(cycleResult(cycle), false)
  cycle.close = 'pagehide'
  assert.equal(cycleResult(cycle), true)

  recordHello(cycle, { ...hello, stray: true, errors: ['full error'] }, 1300, new Set())
  recordHello(cycle, { ...hello, errors: ['full error'] }, 1400, new Set())
  assert.equal(cycle.helloMs, 260)
  assert.deepEqual(cycle.errors, ['full error'])
  assert.equal(cycleResult(cycle), false)

  const reused = newCycle(2000, 2)
  recordHello(reused, { ...hello, bornAt: 2001 }, 2050, new Set([hello.page]))
  reused.close = 'pagehide'
  assert.equal(cycleResult(reused), false)
})

test('soak includes silence at both endpoints and fails on missing acks or slowed timers', () => {
  const soak = { start: 0, end: 5000, visibility: new Set(['visible', 'hidden']),
    sent: new Set([1, 2, 3, 4]), acks: new Map([[1, 1100], [2, 2100], [3, 3100], [4, 4100]]) }
  assert.deepEqual(measureSoak(soak), {
    ticks: 4, acknowledgements: 4, longestGap: 1100, visibility: ['visible', 'hidden'], pass: true
  })
  assert.equal(measureSoak({ ...soak, end: 8000 }).longestGap, 3900)
  soak.acks.delete(4)
  assert.equal(measureSoak(soak).pass, false)
  assert.equal(measureSoak({ ...soak, acks: new Map(), sent: new Set() }).longestGap, 5000)
})
