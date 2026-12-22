// Runs the BUILT plugin in the stand-in app. Build first: node plugin/build.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { App } from './stub-app.mjs'

async function open(count, options) {
  const app = new App(options)
  await app.start()
  await app.spawn(count)
  await app.click(app.main, 'Herd (' + count + ')')
  await app.advance(3000)
  return app
}
const goals = app => app.panes.map(pane => pane.props['aria-label'])
const clean = app => assert.deepEqual(app.faults, [])

for (const [count, columns] of [[1, 1], [3, 2], [10, 4]]) {
  test(count + ' children: mounts, updates, finishes and unmounts without errors', async () => {
    const app = await open(count)
    assert.equal(app.herd.location.hash, '#/herd-view')
    assert.equal(app.panes.length, count)
    assert.equal(app.columns, columns)
    assert.match(app.text, new RegExp(count + ' running'))
    for (let i = 1; i <= count; i++) assert.match(app.panes[i - 1].text, new RegExp('Goal ' + i + 'Running.*opus.*text of ' + i))

    app.children[0].text += ' and more'
    await app.emit('tool', { subagent_id: 'c1', tool_name: 'read_file', tool_preview: 'notes.md' })
    await app.advance(2500)
    assert.match(app.panes[0].text, /Last tool: Read File\("notes.md"\).*and more/)

    await app.finish('c1', { status: 'completed', summary: 'All good', duration_seconds: 61 })
    assert.match(app.panes[0].text, /Done · 1m 01s.*All good/)
    assert.equal(app.panes.length, count)
    await app.advance(31_000)
    assert.equal(app.panes.length, count - 1)
    assert.deepEqual(goals(app), Array.from({ length: count - 1 }, (_, i) => 'Goal ' + (i + 2)))

    await app.click(app.herd, 'Goal 1')
    assert.match(app.text, /All good/)
    await app.click(app.herd, 'Close')
    assert.doesNotMatch(app.text, /All good/)

    clean(app)
    const herd = app.herd
    app.close(herd)
    assert.equal(herd.root, null)
    assert.equal([...app.timers].filter(timer => timer.win === herd).length, 0)
    await app.advance(10_000)
    clean(app)
  })
}

test('the button counts running children, and is absent without any', async () => {
  const app = new App()
  await app.start()
  assert.equal(app.buttons(app.main).length, 0)
  await app.spawn(2)
  assert.deepEqual(app.buttons(app.main).map(node => node.text), ['Herd (2)'])
  await app.finish('c1', { status: 'completed' })
  await app.finish('c2', { status: 'failed' })
  assert.equal(app.buttons(app.main).length, 0)
})

test('the button returns after a reload of the main window, without any event', async () => {
  const app = new App()
  await app.start()
  await app.spawn(3)
  await app.reload(app.main)
  await app.advance(100)
  assert.deepEqual(app.buttons(app.main).map(node => node.text), ['Herd (3)'])
})

test('the command opens the panel, and explains itself without a chat', async () => {
  const app = new App()
  await app.start()
  await app.spawn(1)
  const command = () => app.main.contributions.find(item => item.area === 'palette').data
  assert.equal(command().detail(), '1 running')
  command().run()
  await app.advance(2000)
  assert.equal(app.panes.length, 1)
  app.main.state.focusedSessionId.set(null)
  command().run()
  assert.match(app.faults[0], /Open a chat first/)
})

test('nothing is polled without a Herd window, and polling stops when it closes', async () => {
  const app = new App()
  await app.start()
  await app.spawn(3)
  app.calls = []
  await app.advance(30_000)
  assert.equal(app.calls.length, 0)
  await app.click(app.main, 'Herd')
  await app.advance(20_000)
  const count = method => app.calls.filter(call => call.method === method).length
  assert.ok(count('subagent.list') >= 4 && count('subagent.list') <= 6, 'list ' + count('subagent.list'))
  assert.ok(count('subagent.tail') >= 24 && count('subagent.tail') <= 33, 'tail ' + count('subagent.tail'))
  app.close(app.herd)
  await app.advance(6000)
  app.calls = []
  await app.advance(30_000)
  assert.equal(app.calls.length, 0)
})

test('polling goes on when the main window\'s own timers are slowed, because heartbeats drive it', async () => {
  const app = await open(2)
  app.main.frozen = true
  app.calls = []
  app.children[1].text = 'fresh words'
  await app.advance(20_000)
  assert.ok(app.calls.length > 15)
  assert.match(app.text, /fresh words/)
  assert.doesNotMatch(app.text, /when last seen|not responding/i)
})

test('failed calls keep every pane, mark them stale, and recover', async () => {
  const app = await open(3)
  app.reply = () => { throw new Error('request timed out: subagent.list') }
  await app.advance(20_000)
  assert.equal(app.panes.length, 3)
  assert.match(app.text, /subagent list is not answering/)
  assert.equal(app.text.match(/Running when last seen/g).length, 3)
  app.reply = null
  await app.advance(6000)
  assert.doesNotMatch(app.text, /not answering|when last seen/)
  clean(app)
})

test('a call that never answers does not stop polling for good', async () => {
  const app = await open(1)
  app.reply = () => new Promise(() => {})
  await app.advance(15_000)
  assert.match(app.text, /Running when last seen/)
  app.reply = null
  await app.advance(12_000)
  assert.doesNotMatch(app.text, /when last seen/)
})

test('a child that vanishes reads as unknown and waits to be dismissed', async () => {
  const app = await open(2)
  app.children.shift()
  await app.advance(12_000)
  assert.match(app.panes[0].text, /Goal 1.*Ended, result unknown/)
  await app.advance(60_000)
  assert.equal(app.panes.length, 2)
  await app.click(app.herd, 'Dismiss')
  assert.deepEqual(goals(app), ['Goal 2'])
  await app.click(app.herd, 'Goal 1')
  assert.match(app.text, /no usable finish message/)
})

test('failed panes stay, and a dismissal survives closing and reopening the panel', async () => {
  const app = await open(3)
  await app.finish('c1', { status: 'failed', summary: 'It broke' })
  await app.finish('c2', { status: 'interrupted' })
  await app.advance(60_000)
  assert.equal(app.panes.length, 3)
  assert.match(app.panes[0].text, /Failed.*It broke/)
  await app.click(app.herd, 'Dismiss')
  assert.deepEqual(goals(app), ['Goal 2', 'Goal 3'])
  app.close(app.herd)
  await app.click(app.main, 'Herd (1)')
  await app.advance(3000)
  assert.equal(app.opened, 2)
  assert.deepEqual(goals(app), ['Goal 2', 'Goal 3'])
})

test('the panel stays on its chat when he switches, and moves when he clicks in another', async () => {
  const app = await open(2)
  const first = { chat: app.chat, children: app.children }
  app.chat = { sessionId: 'live-2', storedSessionId: 'stored-2' }
  app.main.root.dirty = true
  await app.advance(5000)
  assert.deepEqual(goals(app), ['Goal 1', 'Goal 2'])
  assert.match(app.text, /2 running/)

  const other = [{ subagent_id: 'z1', goal: 'Other goal', status: 'running', depth: 0, started_at: app.time / 1000 }]
  app.reply = (method, params) => {
    const rows = params.session_id === 'live-2' ? other : first.children
    return method === 'subagent.list' ? { subagents: rows } : { available: false, text: '' }
  }
  await app.emit('start', { subagent_id: 'z1', goal: 'Other goal' }, 'live-2')
  assert.deepEqual(goals(app), ['Goal 1', 'Goal 2'], 'another chat\'s events stay out')
  await app.click(app.main, 'Herd (1)')
  await app.advance(3000)
  assert.deepEqual(goals(app), ['Other goal'])
  assert.equal(app.opened, 1)
  assert.equal(app.focused, 1)
  clean(app)
})

test('closing the main window freezes the panel with its last known state', async () => {
  const app = await open(2)
  const herd = app.herd
  app.close(app.main)
  await app.advance(1000)
  const frozen = app.text
  assert.match(frozen, /Main window closed/)
  assert.match(frozen, /When last seen: 2 running/)
  assert.equal(herd.root.node.all(node => node.props['data-part'] === 'spinner').length, 0)
  await app.advance(120_000)
  assert.equal(app.text, frozen)
})

test('a silent main window is reported without a goodbye', async () => {
  const app = await open(1)
  app.main.dead = app.main.frozen = true
  await app.advance(7000)
  assert.match(app.text, /not responding/)
  assert.match(app.text, /Running when last seen/)
})

test('a reloaded main window picks the panel up again, keeps results, and admits what it missed', async () => {
  const app = await open(3)
  await app.finish('c1', { status: 'completed', summary: 'Kept' })
  app.children = app.children.filter(row => row.subagent_id !== 'c2')
  await app.reload(app.main)
  await app.advance(13_000)
  assert.doesNotMatch(app.text, /Main window closed|not responding/)
  assert.match(app.panes[0].text, /Done.*Kept/)
  assert.match(app.panes[1].text, /Ended, result unknown/)
  assert.match(app.panes[2].text, /Running/)
  assert.equal(app.opened, 1)
  assert.equal(app.focused, 0, 'a reload must not raise the window')
})

test('a reloaded main window whose chat has a new live id follows the stored id', async () => {
  const app = await open(2)
  app.chat = { sessionId: 'live-9', storedSessionId: 'stored-1' }
  app.owner = 'live-9'
  await app.reload(app.main)
  await app.advance(8000)
  assert.equal(app.panes.length, 2)
  assert.doesNotMatch(app.text, /when last seen|not answering/i)
  await app.finish('c1', { status: 'completed', summary: 'After the reload' })
  assert.match(app.text, /After the reload/)
})

test('a reloaded Herd window gets itself drawn again and is given its results back', async () => {
  const app = await open(2)
  await app.finish('c1', { status: 'failed', summary: 'Still here' })
  await app.advance(60_000)
  await app.reload(app.herd)
  assert.equal(app.panes.length, 0, 'the host judged the path a chat before the plugin loaded')
  await app.advance(5000)
  assert.deepEqual(goals(app), ['Goal 1', 'Goal 2'])
  assert.match(app.text, /Still here/)
  clean(app)
})

test('switching profile in the main window is explained and asks the wrong gateway nothing', async () => {
  const app = await open(1)
  app.main.state.profile.set('work')
  app.calls = []
  await app.advance(15_000)
  assert.equal(app.calls.length, 0)
  assert.match(app.text, /switched profile/)
  app.main.state.profile.set('default')
  await app.advance(6000)
  assert.doesNotMatch(app.text, /switched profile|when last seen/)
})

test('live text follows the end, holds still while he reads back, and follows again', async () => {
  const app = await open(1)
  const box = () => app.herd.root.node.all(node => node.props['aria-label'] === 'Live text')[0]
  assert.equal(box().scrollTop, box().scrollHeight)
  box().scrollTop = 100
  box().props.onScroll()
  await app.settle()
  app.children[0].text = 'text of 1 plus news'
  await app.advance(3000)
  assert.equal(box().scrollTop, 100)
  assert.doesNotMatch(box().text, /news/)
  await app.click(app.herd, 'Jump to latest')
  assert.match(box().text, /news/)
  assert.equal(box().scrollTop, box().scrollHeight)
})

test('a narrow window is one column', async () => {
  const app = await open(3)
  app.herd.innerWidth = 420
  app.herd.fire('resize')
  await app.settle()
  assert.equal(app.columns, 1)
})

test('the self-test is off by default, and with a runId writes pane snapshots without live text', async () => {
  const off = await open(1)
  await off.advance(12_000)
  assert.deepEqual(off.files, {})

  const transform = source => source.replace("{ runId: '', opens: 10, soakSeconds: 0 }", "{ runId: 'r1', opens: 2, soakSeconds: 5 }")
  const app = new App({ transform })
  await app.start()
  await app.spawn(3)
  await app.advance(40_000)
  const lines = app.files['phase-1-selftest.txt'].trim().split('\n')
  assert.deepEqual(lines.filter(line => line.startsWith('FAIL')), [])
  assert.ok(lines.includes('PASS Cold opens 2/2'))
  const shots = lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.ok(shots.length >= 4)
  assert.equal(shots.at(-1).at - shots.at(-2).at, 5000)
  assert.deepEqual(shots.at(-1).panes.map(pane => [pane.id, pane.goal, pane.status, pane.textLength]),
    [['c1', 'Goal 1', 'running', 9], ['c2', 'Goal 2', 'running', 9], ['c3', 'Goal 3', 'running', 9]])
  assert.doesNotMatch(app.files['phase-1-selftest.txt'], /text of/)
  clean(app)
})

test('a slow gateway is asked three things at a time, is waited for, and every pane still gets its text', async () => {
  const app = await open(10)
  await app.advance(4000)
  let busy = 0
  let most = 0
  app.delay = method => method === 'subagent.tail' ? 6000 : 0
  app.onCall = (method, delta) => { if (method === 'subagent.tail') most = Math.max(most, busy += delta) }
  for (const child of app.children) child.text += ' LATER'
  await app.advance(13_000)
  assert.ok(most <= 3, 'at once: ' + most)
  assert.ok(app.panes.some(pane => /Text is \d+s behind/.test(pane.text)), 'a pane with old text says so')
  await app.advance(14_000)
  for (const pane of app.panes) assert.match(pane.text, /LATER/)
  clean(app)
})
