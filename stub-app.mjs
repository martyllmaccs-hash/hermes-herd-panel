// A stand-in for the Desktop app, for tests only: a tiny React, a tiny DOM, the few SDK members the
// plugin uses, two windows with a relay between them, a fake gateway and a fake clock. It runs the
// BUILT plugin file the way sdk/runtime.ts does: import specifiers swapped for shims over globals.
import { readFileSync } from 'node:fs'

// -- React -----------------------------------------------------------------------

let currentInstance
let hookIndex

const sameDeps = (a, b) => Boolean(a && b) && a.length === b.length && a.every((value, i) => Object.is(value, b[i]))

function hook(create) {
  if (!currentInstance) throw new Error('Hook called outside render')
  const index = hookIndex++
  if (index === currentInstance.hooks.length) {
    if (currentInstance.rendered) throw new Error('More hooks than during the previous render')
    currentInstance.hooks.push(create())
  }
  return currentInstance.hooks[index]
}

function effectHook(layout) {
  return (run, deps) => {
    const slot = hook(() => ({ effect: true, layout, first: true }))
    slot.pending = slot.first || !sameDeps(slot.deps, deps)
    slot.first = false
    slot.run = run
    slot.deps = deps
  }
}

export const React = {
  createElement(type, props, ...children) {
    if (type === undefined || type === null) throw new Error('createElement: type is ' + type)
    const { key = null, ref = null, ...rest } = props ?? {}
    if (children.length) rest.children = children.length === 1 ? children[0] : children
    return { element: true, type, key, ref, props: rest }
  },
  useState(initial) {
    const instance = currentInstance
    const slot = hook(() => {
      const created = { value: typeof initial === 'function' ? initial() : initial }
      created.set = next => {
        const value = typeof next === 'function' ? next(created.value) : next
        if (instance.dead || Object.is(value, created.value)) return
        created.value = value
        instance.root.dirty = true
      }
      return created
    })
    return [slot.value, slot.set]
  },
  useRef: initial => hook(() => ({ current: initial })),
  useEffect: effectHook(false),
  useLayoutEffect: effectHook(true),
  useSyncExternalStore(subscribe, getSnapshot) {
    const instance = currentInstance
    const value = getSnapshot()
    if (!Object.is(value, getSnapshot())) throw new Error('getSnapshot is not stable')
    const slot = hook(() => ({}))
    slot.value = value
    React.useEffect(() => {
      const check = () => { if (!instance.dead && !Object.is(slot.value, getSnapshot())) instance.root.dirty = true }
      check()
      return subscribe(check)
    }, [subscribe])
    return value
  }
}

const isBlank = child => child === null || child === undefined || child === false || child === true

function flatten(children, prefix = '') {
  const out = []
  const list = Array.isArray(children) ? children : [children]
  list.forEach((child, index) => {
    if (Array.isArray(child)) {
      const keys = child.filter(item => item?.element).map(item => item.key)
      if (keys.some(key => key === null)) throw new Error('A list child has no key')
      if (new Set(keys).size !== keys.length) throw new Error('Duplicate keys: ' + keys)
      out.push(...flatten(child, prefix + index + ':'))
    } else if (!isBlank(child)) out.push([prefix + (child.key ?? '#' + index), child])
  })
  return out
}

export class Node {
  constructor(tag) {
    Object.assign(this, { tag, props: {}, children: [], parent: null, scrollTop: 0, scrollHeight: 500, clientHeight: 100, clientWidth: 0 })
  }
  get text() { return this.children.map(child => typeof child === 'string' ? child : child.text).join('') }
  all(test) {
    return this.children.flatMap(child => typeof child === 'string' ? [] : [...(test(child) ? [child] : []), ...child.all(test)])
  }
}

function destroy(instance) {
  instance.children?.forEach(destroy)
  for (const slot of instance.hooks) if (slot.effect) slot.clean?.()
  if (instance.element?.ref) instance.element.ref.current = null
  instance.dead = true
}

function reconcile(root, holder, children, node) {
  const previous = holder.children ?? new Map()
  const next = new Map()
  node.children = []
  for (const [key, child] of flatten(children)) {
    if (!child.element) { node.children.push(String(child)); continue }
    let instance = previous.get(key)
    if (instance && instance.element.type !== child.type) instance = undefined
    instance ??= { root, hooks: [], rendered: false, dead: false }
    instance.element = child
    next.set(key, instance)
    if (typeof child.type === 'string') {
      instance.node ??= new Node(child.type)
      instance.node.parent = node
      instance.node.props = child.props
      if (child.ref) child.ref.current = instance.node
      node.children.push(instance.node)
      reconcile(root, instance, child.props.children, instance.node)
    } else {
      const outer = [currentInstance, hookIndex]
      currentInstance = instance
      hookIndex = 0
      let output
      try { output = child.type(child.props) } finally { [currentInstance, hookIndex] = outer }
      if (output === undefined) throw new Error((child.type.name || 'component') + ' returned undefined')
      instance.rendered = true
      const part = new Node('part')
      reconcile(root, instance, output, part)
      for (const item of part.children) {
        if (typeof item !== 'string') item.parent = node
        node.children.push(item)
      }
    }
    root.order.push(instance)
  }
  for (const [key, instance] of previous) if (next.get(key) !== instance) destroy(instance)
  holder.children = next
}

export function createRoot() {
  const root = { dirty: false, order: [], node: new Node('root'), element: null, renders: 0 }
  const effects = layout => {
    for (const instance of root.order) {
      for (const slot of instance.hooks) {
        if (!slot.effect || slot.layout !== layout || !slot.pending) continue
        slot.pending = false
        slot.clean?.()
        slot.clean = slot.run()
      }
    }
  }
  root.render = element => {
    root.element = element
    root.dirty = true
    root.flush()
  }
  root.flush = () => {
    for (let i = 0; root.dirty; i++) {
      if (i > 50) throw new Error('Render loop')
      root.dirty = false
      root.order = []
      root.renders++
      reconcile(root, root, root.element, root.node)
      effects(true)
      effects(false)
    }
  }
  return root
}

// -- the app ---------------------------------------------------------------------

const atom = value => {
  const listeners = new Set()
  return {
    get: () => value,
    set(next) { value = next; listeners.forEach(listener => listener(next)) },
    subscribe(listener) { listeners.add(listener); listener(value); return () => listeners.delete(listener) }
  }
}

const built = readFileSync(new URL('dist/herd-panel/plugin.js', import.meta.url), 'utf8')
let serial = 0

const shim = (global, names) => 'data:text/javascript,' + encodeURIComponent(
  'const m = globalThis.' + global + '; export const { ' + names.join(', ') + ' } = m')

/** One module instance per window, each with its own window, document and clock. */
async function evaluate(win, sdk, transform) {
  const name = '__herd' + ++serial
  globalThis[name] = { win, sdk, React }
  const source = transform(built)
    .replace("from '@hermes/plugin-sdk'", () => 'from "' + shim(name + '.sdk', Object.keys(sdk)) + '"')
    .replace("from 'react'", () => 'from "' + shim(name + '.React', Object.keys(React)) + '"')
  const scope = '\nconst { win: window } = globalThis.' + name +
    '; const { document, performance, Date, console, ResizeObserver } = window;\n'
  return (await import('data:text/javascript,' + encodeURIComponent(source + scope))).default
}

export class App {
  constructor({ transform = source => source } = {}) {
    Object.assign(this, { transform, time: 1_800_000_000_000, windows: [], timers: new Set(), calls: [], children: [], files: {},
      storage: new Map(), faults: [], opened: 0, focused: 0, reply: null })
  }

  // -- windows

  makeWindow(kind, search, hash) {
    const app = this
    const target = new EventTarget()
    const session = new Map()
    const win = {
      kind, app, innerWidth: 1400, root: null, contributions: [], disposers: [], listeners: new Map(),
      session, judged: null, dead: false,
      location: { search, protocol: 'file:', hash },
      sessionStorage: { getItem: key => session.get(key) ?? null, setItem: (key, value) => { session.set(key, String(value)) } },
      addEventListener: (...args) => target.addEventListener(...args),
      removeEventListener: (...args) => target.removeEventListener(...args),
      fire: type => target.dispatchEvent(new Event(type)),
      Date: { now: () => app.time },
      document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
      console: { info() {}, error: text => app.faults.push(text) },
      ResizeObserver: class { observe() {} disconnect() {} }
    }
    win.boot = app.time
    win.performance = { now: () => app.time - win.boot, timeOrigin: app.time }
    win.relayHandlers = new Set()
    win.hermesDesktop = {
      openSessionWindow: async (key, options) => app.openHerd(key, options),
      windowRelay: {
        send: payload => {
          const copy = structuredClone(payload)
          for (const other of app.windows) {
            if (other !== win) queueMicrotask(() => { if (!other.dead) other.relayHandlers.forEach(handler => handler(structuredClone(copy))) })
          }
        },
        onMessage: handler => { win.relayHandlers.add(handler); return () => win.relayHandlers.delete(handler) }
      },
      windowControls: { close: () => app.close(win) }
    }
    app.windows.push(win)
    return win
  }

  async openHerd(key, options) {
    if (key !== 'herd-panel' || options?.watch !== true) throw new Error('Unexpected window request')
    if (this.herd) { this.focused++; return { ok: true } }
    this.opened++
    this.herd = this.makeWindow('herd', '?win=secondary&watch=1&connectionId=', '#/herd-panel')
    this.judge(this.herd)
    await this.load(this.herd)
    return { ok: true }
  }

  async load(win) {
    const plugin = await evaluate(win, this.sdk(win), this.transform)
    plugin.register(this.context(win))
    this.draw(win)
  }

  unload(win) {
    win.root?.render(null)
    win.disposers.splice(0).forEach(dispose => dispose())
    win.contributions = []
    win.root = null
  }

  close(win) {
    win.fire('pagehide')
    this.unload(win)
    win.dead = true
    this.windows.splice(this.windows.indexOf(win), 1)
    if (win === this.herd) this.herd = null
  }

  async reload(win) {
    win.fire('pagehide')
    this.unload(win)
    win.boot = this.time
    win.performance = { now: () => this.time - win.boot, timeOrigin: this.time }
    this.judge(win)
    await this.load(win)
  }

  navigate(win, path) {
    if (win.location.hash === '#' + path) return
    win.location.hash = '#' + path
    this.judge(win)
    win.fire('hashchange')
    this.draw(win)
  }

  /** KeptChatRoutes: a path is judged once, when it is reached, and not again while it stays. */
  judge(win) {
    const path = win.location.hash.slice(1)
    win.judged = win.contributions.some(item => item.area === 'routes' && item.data.path === path) ? path : null
  }

  draw(win) {
    const area = win.kind === 'herd' ? 'routes' : 'composer.top'
    const item = win.contributions.find(entry => entry.area === area && (win.kind !== 'herd' || entry.data.path === win.judged))
    if (!item) {
      win.root?.render(null)
      win.root = null
      return
    }
    win.root ??= createRoot()
    win.root.render(item.render())
  }

  // -- SDK

  context(win) {
    const app = this
    const track = dispose => { win.disposers.push(dispose); return dispose }
    const timer = (fn, ms, every) => {
      const entry = { win, fn, ms, every, at: app.time + ms }
      app.timers.add(entry)
      return track(() => app.timers.delete(entry))
    }
    return {
      register(item) { win.contributions.push(item) },
      onDispose: track,
      onEvent(type, listener) {
        const entry = [type, listener]
        const set = win.listeners.get(type) ?? new Set()
        win.listeners.set(type, set.add(entry[1]))
        return track(() => set.delete(listener))
      },
      setTimeout: (fn, ms) => timer(fn, ms, false),
      setInterval: (fn, ms) => timer(fn, ms, true),
      addEventListener(target, type, listener) {
        target.addEventListener(type, listener)
        return track(() => target.removeEventListener(type, listener))
      },
      storage: { get: (key, fallback) => app.storage.has(key) ? JSON.parse(app.storage.get(key)) : fallback,
        set: (key, value) => { app.storage.set(key, JSON.stringify(value)) } },
      files: { dataFolder: 'data', writeText: async (_folder, path, text) => { app.files[path] = text; return { ok: true } } }
    }
  }

  sdk(win) {
    const app = this
    win.state = { profile: atom('default'), connectionId: atom('local'), gateway: atom('open'), activeSessionId: atom(null),
      focusedSessionId: atom(null), focusedStoredSessionId: atom(null), focusedSessionOwner: atom(null) }
    if (win.kind === 'main') win.state.focusedSessionId.set(app.chat.sessionId)
    if (win.kind === 'main') win.state.focusedStoredSessionId.set(app.chat.storedSessionId)
    const part = (tag, name) => props => React.createElement(tag, { ...props, 'data-part': name })
    return {
      host: {
        state: win.state,
        navigate: path => app.navigate(win, path),
        notify: note => app.faults.push('notify ' + note.message),
        notifyError: error => app.faults.push(String(error)),
        request: async (method, params, timeoutMs = Infinity) => {
          if (win.kind !== 'main') throw new Error('Only the main window may call the gateway')
          app.calls.push({ method, params, at: app.time })
          const wait = app.delay?.(method) ?? 0
          app.onCall?.(method, 1)
          try {
            if (wait) await new Promise(resolve => app.timers.add({ win, at: app.time + Math.min(wait, timeoutMs), fn: resolve }))
            if (wait > timeoutMs) throw new Error('request timed out: ' + method)
            return app.answer(method, params)
          } finally {
            app.onCall?.(method, -1)
          }
        }
      },
      useComposerSession: () => app.chat,
      randomUuid: () => 'uuid-' + ++serial,
      Button: part('button', 'button'),
      StatusDot: ({ tone }) => React.createElement('span', { 'data-part': 'dot', 'data-tone': tone }),
      GlyphSpinner: () => React.createElement('span', { 'data-part': 'spinner' }),
      COMPOSER_AREAS: { top: 'composer.top' }, PALETTE_AREA: 'palette', ROUTES_AREA: 'routes'
    }
  }

  answer(method, params) {
    if (this.reply) return this.reply(method, params)
    if (params.session_id !== this.owner) throw new Error('session not found or not owned by this transport')
    if (method === 'subagent.list') return { subagents: this.children.map(({ text: _text, ...row }) => row), delegations: [] }
    const child = this.children.find(row => row.subagent_id === params.subagent_id)
    return { subagent_id: params.subagent_id, available: Boolean(child?.text), text: child?.text ?? '', truncated: false }
  }

  // -- driving it

  async start({ sessionId = 'live-1', storedSessionId = 'stored-1' } = {}) {
    this.chat = { sessionId, storedSessionId }
    this.owner = sessionId
    this.main = this.makeWindow('main', '', '#/stored-1')
    await this.load(this.main)
    await this.advance(0)
  }

  async settle() {
    for (let i = 0; i < 8; i++) {
      await new Promise(resolve => setImmediate(resolve))
      for (const win of this.windows) win.root?.flush()
    }
  }

  async advance(ms) {
    await this.settle()
    const end = this.time + ms
    while (this.time < end) {
      this.time = Math.min(end, this.time + 100)
      for (const entry of [...this.timers]) {
        if (!this.timers.has(entry) || entry.at > this.time || entry.win.frozen) continue
        if (entry.every) entry.at = this.time + entry.ms
        else this.timers.delete(entry)
        entry.fn()
      }
      await this.settle()
    }
  }

  async emit(type, payload, sessionId = this.owner) {
    const event = { type: 'subagent.' + type, session_id: sessionId, payload }
    this.main.listeners.get(event.type)?.forEach(listener => listener(event))
    await this.settle()
  }

  async spawn(count) {
    for (let i = 1; i <= count; i++) {
      const row = { subagent_id: 'c' + i, parent_id: null, depth: 0, goal: 'Goal ' + i, delegation_id: 'd1', model: 'opus',
        started_at: this.time / 1000, status: 'running', tool_count: 0, last_tool: null, accepting_steer: true,
        child_session_id: null, text: 'text of ' + i }
      this.children.push(row)
      await this.emit('start', { subagent_id: row.subagent_id, goal: row.goal, task_count: count, task_index: i - 1, depth: 0, status: 'running' })
    }
  }

  async finish(childId, payload) {
    this.children = this.children.filter(row => row.subagent_id !== childId)
    await this.emit('complete', { subagent_id: childId, goal: '', task_count: 1, task_index: 0, ...payload })
  }

  buttons(win) { return win?.root ? win.root.node.all(node => node.props['data-part'] === 'button') : [] }

  async click(win, label) {
    const button = this.buttons(win).find(node => node.text === label) ?? this.buttons(win).find(node => node.text.startsWith(label))
    if (!button) throw new Error('No button "' + label + '" among: ' + this.buttons(win).map(node => node.text).join(' | '))
    button.props.onClick()
    await this.settle()
  }

  get text() { return this.herd?.root?.node.text ?? '' }
  get panes() { return this.herd?.root ? this.herd.root.node.all(node => node.tag === 'section') : [] }
  get columns() { return Number(this.herd.root.node.all(node => node.tag === 'main')[0].props.style.gridTemplateColumns?.match(/\d+/)[0]) }
}
