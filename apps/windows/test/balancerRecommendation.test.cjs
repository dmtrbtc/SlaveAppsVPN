const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const ts = require('typescript')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const runtime = require('react/jsx-runtime')

// Run checked-in TS/TSX, with only explicit dependencies. Electron and probes stay in memory.
const compiled = new Map()
function load(file, imports = {}, globals = {}) {
  if (!compiled.has(file)) {
    const source = fs.readFileSync(path.resolve(__dirname, '../src', file), 'utf8')
    compiled.set(file, ts.transpileModule(source, { fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
    }}).outputText)
  }
  const out = {}
  new Function('exports', 'require', ...Object.keys(globals), compiled.get(file))(out, key => {
    assert.ok(Object.hasOwn(imports, key), 'unexpected module ' + key)
    return imports[key]
  }, ...Object.values(globals))
  return out
}
const channels = load('shared/ipc/channels.ts')
const C = channels.IpcChannel
const { NodeBalancer } = load('../../../packages/runtime/src/balancer/NodeBalancer.ts', {}, {
  setInterval: () => 1, clearInterval() {}, Date: { now: () => 10000 },
})
const tick = () => new Promise(resolve => setImmediate(resolve))
const nodes = ['Node-C', 'Node-A', 'Node-B'].map(name => ({
  name, id: name, countryName: 'Fixture', countryCode: 'XX', availability: 'online', proxyType: 'vless',
}))

function fixture(mobile = false, initial = 'manual', state = 'connected', timers = {}, measure = name => name === 'Node-B' ? 5 : 250) {
  const calls = [], events = [], notices = []
  const bus = new EventEmitter()
  const window = {}
  const emit = (channel, data) => {
    events.push([channel, data])
    bus.emit(channel, {}, data)
  }
  const probe = Promise.withResolvers()
  class ControlledBalancer extends NodeBalancer {
    constructor(_prober, engine) {
      super({ probe: async name => { await probe.promise; return measure(name) } }, engine)
    }
  }
  const { NodeBalancerService } = load('main/services/NodeBalancerService.ts', {
    '@slave-vpn/runtime': { NodeBalancer: ControlledBalancer }, '../../shared/ipc/channels': channels,
    '../window': { sendToRenderer: emit }, '../logger': { getLogger: () => ({ info() {} }) },
  })
  const service = new NodeBalancerService(0, '')
  service.configure(['Node-A', 'Node-B'])
  const reads = []
  const handlersByChannel = new Map()
  bus.invoke = async (channel, data) => {
    calls.push([channel, data])
    if (handlersByChannel.has(channel)) return handlersByChannel.get(channel)(data)
    if (channel === C.VPN_GET_STATUS) {
      const deferred = Promise.withResolvers()
      reads.push(deferred)
      return deferred.promise
    }
    if (channel === C.VPN_SET_BALANCER_ENABLED) await service.setEnabled(data.enabled)
    return { ok: true, data: channel === C.VPN_GET_BALANCER_STATE ? service.getState() : undefined }
  }
  load('preload/index.ts', {
    electron: { ipcRenderer: bus, contextBridge: { exposeInMainWorld: (key, value) => { window[key] = value } } },
    '../shared/ipc/channels': channels,
  }, { console: { log() {} } })
  const api = load('renderer/src/lib/api/ipc-adapter.ts', {}, { window, ...timers })
  const platform = { IS_MOBILE: mobile }
  const store = load('renderer/src/stores/vpn.store.ts', {
    zustand: require('zustand'), 'zustand/middleware': require('zustand/middleware'),
    '@slave-vpn/shared': { INITIAL_VPN_STATUS: { state: 'disconnected' }, EMPTY_TRAFFIC_STATS: {} },
    '../lib/api': api, '../lib/platform': platform,
    './connection-target': load('renderer/src/stores/connection-target.ts'),
  })
  const { getState, setState } = store.useVpnStore
  getState().subscribeToEvents()
  setState({ proxyList: nodes })
  emit(C.EVENT_VPN_STATUS, { state })
  if (initial === 'auto') emit(C.EVENT_PROXY_CHANGED, store.AUTO_GROUP)
  if (initial !== 'unknown') emit(C.EVENT_PROXY_CHANGED, 'Node-A')
  events.length = 0

  function view(page = false) {
    // Real React server render with current store snapshot. Capture only explicit button actions.
    const handlers = []
    function button({ children, onClick, disabled, className }) {
      const id = handlers.push(onClick) - 1
      return React.createElement('button', { 'data-action': id, disabled, className }, children)
    }
    const wrap = render => (type, props, key) => render(type === 'button' ? button : type, props, key)
    const ui = { notify: n => notices.push(n), serverFavorites: [] }
    const prefix = page ? '../' : '../../'
    const lib = {
      react: React, 'react/jsx-runtime': { ...runtime, jsx: wrap(runtime.jsx), jsxs: wrap(runtime.jsxs) },
      'framer-motion': { motion: { div: ({ children }) => children, button } },
      'lucide-react': new Proxy({}, { get: (_, icon) => () => React.createElement('i', { 'data-icon': icon }) }),
      [prefix + 'lib/utils']: { cn: (...parts) => parts.filter(Boolean).join(' '), countryFlagEmoji: () => '' },
      [prefix + 'lib/platform']: platform, [prefix + 'lib/api']: api,
      [prefix + 'lib/node-latency']: load('renderer/src/lib/node-latency.ts'),
      [prefix + 'lib/server-health']: load('renderer/src/lib/server-health.ts'),
      [prefix + 'stores/vpn.store']: { ...store, useVpnStore: selector => selector(getState()) },
      [prefix + 'stores/ui.store']: { useUIStore: selector => selector ? selector(ui) : ui },
      '../hooks/useServers': { useServers: () => ({ data: nodes }) },
      '../hooks/useSettings': { useSettings: () => ({}), useSettingsMutation: () => ({}) },
      '../components/ui/input': { Input: () => null }, '../components/ui/button': { Button: button },
      '../components/ui/badge': { Badge: ({ children }) => children },
      '../components/ui/segmented': { Segmented: () => null }, '../components/ui/states': {},
    }
    const component = page ? load('renderer/src/pages/ServersPage.tsx', lib).ServersPage
      : load('renderer/src/components/connection/ConnectionTargetSelector.tsx', lib).ConnectionTargetSelector
    const html = renderToStaticMarkup(React.createElement(component))
    const buttons = [...html.matchAll(/<button data-action="(\d+)"[^>]*>.*?<\/button>/gs)]
    function one(pattern) {
      const matches = buttons.filter(b => pattern.test(b[0]))
      assert.equal(matches.length, 1, String(pattern))
      return matches[0]
    }
    return {
      html, row: name => one(new RegExp('>' + name + '<'))[0],
      async clickNode(name) {
        const match = one(new RegExp('>' + name + '<'))
        assert.doesNotMatch(match[0], / disabled=/)
        handlers[match[1]]()
        await tick()
      },
      async clickAuto() {
        const match = one(/data-icon="Bot"/)
        assert.doesNotMatch(match[0], / disabled=/)
        handlers[match[1]]()
        await tick()
      },
    }
  }
  function read() {
    const pending = getState().fetchStatus()
    const request = reads.shift()
    assert.ok(request)
    return {
      async reply(activeProxy) {
        request.resolve({ ok: true, data: { state: 'connected', activeProxy } })
        await pending
      },
      async fail() {
        request.resolve({ ok: false, error: { code: 'UNAVAILABLE', message: 'Fixture' } })
        await pending
      },
    }
  }
  return { handlersByChannel, calls, events, emit, getState, service, view, notices, read,
    finish: async () => { probe.resolve(); await tick() },
  }
}

function checkRows(f) {
  for (const page of [false, true]) {
    const v = f.view(page)
    assert.match(v.row('Node-A'), /активен/i)
    assert.doesNotMatch(v.row('Node-B'), /активен|выбран|data-icon="(Bot|Check|Activity)"|border-accent/i)
    if (!page) assert.match(v.html, /Рекомендация[^]*>Node-B</)
  }
}
for (const mode of ['manual', 'auto']) {
  test(mode + ': real ranking B leaves confirmed A and target intact, then real channel C works', async () => {
    const f = fixture(false, mode)
    const selected = mode === 'manual' ? 'Node-A' : 'SLAVE-AUTO'
    const snapshot = () => [f.getState().selectedProxy, f.getState().activeProxy]
    assert.deepEqual(snapshot(), [selected, 'Node-A'])
    await f.service.setEnabled(true)
    await f.finish()
    assert.equal(f.getState().balancerState.currentBest, 'Node-B')
    assert.equal(f.events.filter(([c, v]) => c === C.EVENT_BALANCER_STATE && v.currentBest === 'Node-B').length, 1)
    assert.deepEqual(f.calls, [])
    assert.deepEqual({ target: snapshot(), changes: f.events.filter(([c]) => c === C.EVENT_PROXY_CHANGED) },
      { target: [selected, 'Node-A'], changes: [] })
    checkRows(f)
    f.emit(C.EVENT_PROXY_CHANGED, 'Node-C')
    assert.deepEqual(snapshot(), [mode === 'manual' ? 'Node-C' : selected, 'Node-C'])
    for (const page of [false, true]) assert.match(f.view(page).row('Node-C'), /активен/i)
    assert.deepEqual(f.calls, [])
  })
}

test('state-only IPC with B cannot decorate B as active on either screen', () => {
  const f = fixture()
  f.emit(C.EVENT_BALANCER_STATE, { enabled: true, currentBest: 'Node-B', nodes: [] })
  checkRows(f)
})

test('no confirmed proxy and no score never mark the first row as chosen on Windows', async () => {
  const f = fixture(false, 'unknown', 'disconnected')
  assert.doesNotMatch(f.view().row('Node-C'), /выбран|активен|border-accent/i)
  await f.service.setEnabled(true)
  assert.match(f.view().html, /Нет рекомендации/)
  await f.finish()
  assert.doesNotMatch(f.view().row('Node-B'), /выбран|активен|border-accent/i)
  assert.deepEqual(f.calls, [])
})

test('disabled during probe never selects late B', async () => {
  const f = fixture()
  await f.service.setEnabled(true)
  await f.service.setEnabled(false)
  await f.finish()
  assert.equal(f.getState().balancerState.enabled, false)
  assert.deepEqual([f.getState().selectedProxy, f.getState().activeProxy], ['Node-A', 'Node-A'])
  assert.deepEqual(f.events.filter(([c]) => c === C.EVENT_PROXY_CHANGED), [])
  assert.deepEqual(f.calls, [])
})

for (const page of [false, true]) {
  test('Windows explicit enable advertises advice only, page=' + page, async () => {
    const f = fixture()
    await f.view(page).clickAuto()
    const enabled = [[C.VPN_SET_BALANCER_ENABLED, { enabled: true }], [C.VPN_GET_BALANCER_STATE, undefined]]
    assert.deepEqual(f.calls, enabled)
    assert.match(f.notices[0].title, /Рекомендации/)
    await f.finish()
    assert.deepEqual(f.calls, enabled)
    if (!page) {
      assert.match(f.view().html, /Выбрать Node-B/)
      await f.view().clickAuto()
      assert.deepEqual(f.calls.slice(2), [[C.VPN_SET_BALANCER_ENABLED, { enabled: false }],
        [C.VPN_GET_BALANCER_STATE, undefined], [C.VPN_SET_PROXY, { proxyName: 'Node-B' }]])
    }
  })

  test('Android explicit selectAuto retains group and leaf, page=' + page, async () => {
    const f = fixture(true)
    await f.view(page).clickAuto()
    assert.deepEqual(f.calls, [[C.VPN_SET_PROXY, { proxyName: 'SLAVE-AUTO' }]])
    assert.deepEqual([f.getState().selectedProxy, f.getState().activeProxy], ['SLAVE-AUTO', 'Node-A'])
    assert.match(f.notices[0].title, /Автовыбор/)
  })
}

test('explicit Windows toggle with no score keeps first-node choice, only on click', async () => {
  const f = fixture()
  await f.service.setEnabled(true)
  assert.deepEqual(f.calls, [])
  await f.view().clickAuto()
  assert.deepEqual(f.calls, [[C.VPN_SET_BALANCER_ENABLED, {enabled: false}],
    [C.VPN_GET_BALANCER_STATE, undefined], [C.VPN_SET_PROXY, {proxyName: 'Node-C'}]])
  await f.finish()
  assert.equal(f.getState().activeProxy, 'Node-A')
})

test('ServersPage offline action keeps the explicit connect, later ranking adds no writes', async () => {
  const f = fixture(false, 'manual', 'disconnected')
  const page = f.view(true)
  await page.clickAuto()
  const requested = [[C.VPN_SET_BALANCER_ENABLED, {enabled: true}],
    [C.VPN_GET_BALANCER_STATE, undefined], [C.VPN_CONNECT, undefined]]
  assert.deepEqual(f.calls, requested)
  await f.finish()
  assert.deepEqual(f.calls, requested)
  assert.match(page.html, /Подключить и включить рекомендации/)
})

test('Windows AUTO clears an unconfirmed leaf and never infers it from a late score', () => {
  const f = fixture()
  function verifyUnknown() {
    assert.equal(f.getState().selectedProxy, 'SLAVE-AUTO')
    assert.equal(f.getState().activeProxy, null)
    for (const page of [false, true]) {
      const view = f.view(page)
      for (const node of nodes) assert.doesNotMatch(view.row(node.id), /активен|выбран/i)
    }
    assert.deepEqual(f.calls, [])
  }
  f.emit(C.EVENT_PROXY_CHANGED, 'SLAVE-AUTO')
  verifyUnknown()
  f.emit(C.EVENT_VPN_STATUS, { state: 'connected' })
  f.emit(C.EVENT_BALANCER_STATE, { enabled: true, currentBest: 'Node-A', nodes: [] })
  verifyUnknown()
  f.emit(C.EVENT_VPN_STATUS, { state: 'connected', activeProxy: 'SLAVE-AUTO' })
  verifyUnknown()
  f.emit(C.EVENT_VPN_STATUS, { state: 'connected', activeProxy: 'Node-B' })
  assert.equal(f.getState().selectedProxy, 'SLAVE-AUTO')
  for (const page of [false, true]) assert.match(f.view(page).row('Node-B'), /активен/i)
  f.emit(C.EVENT_VPN_STATUS, { state: 'disconnected', activeProxy: 'Node-B' })
  verifyUnknown()
  f.emit(C.EVENT_VPN_STATUS, { state: 'connected' })
  verifyUnknown()
})

test('Windows observed leaf and manual target stay independent, Android keeps its leaf events', () => {
  const desktop = fixture()
  desktop.emit(C.EVENT_VPN_STATUS, { state: 'connected', activeProxy: 'Node-B' })
  assert.equal(desktop.getState().selectedProxy, 'Node-A')
  assert.equal(desktop.getState().activeProxy, 'Node-B')
  for (const page of [false, true]) {
    const view = desktop.view(page)
    assert.match(view.row('Node-A'), /выбран/i)
    assert.doesNotMatch(view.row('Node-A'), /активен/i)
    assert.match(view.row('Node-B'), /активен/i)
  }
  const android = fixture(true)
  android.emit(C.EVENT_PROXY_CHANGED, 'SLAVE-AUTO')
  android.emit(C.EVENT_VPN_STATUS, { state: 'connected' })
  assert.equal(android.getState().activeProxy, 'Node-A')
  android.emit(C.EVENT_PROXY_CHANGED, 'Node-C')
  assert.equal(android.getState().selectedProxy, 'SLAVE-AUTO')
  assert.equal(android.getState().activeProxy, 'Node-C')
})

for (const newerFirst of [true, false]) {
  test('Windows latest status request wins, newer first=' + newerFirst, async () => {
    const f = fixture(false, 'auto')
    const older = f.read()
    const newer = f.read()
    if (newerFirst) {
      await newer.reply('Node-B')
      await older.reply('Node-C')
    } else {
      await older.reply('Node-C')
      assert.equal(f.getState().activeProxy, 'Node-A')
      await newer.reply('Node-B')
    }
    assert.equal(f.getState().selectedProxy, 'SLAVE-AUTO')
    assert.equal(f.getState().activeProxy, 'Node-B')
    for (const page of [false, true]) {
      const view = f.view(page)
      assert.match(view.row('Node-B'), /активен/i)
      for (const n of ['Node-A', 'Node-C']) assert.doesNotMatch(view.row(n), /активен/i)
    }
  })
}

test('Windows failed latest read preserves prior observation and supersedes pending read', async () => {
  const f = fixture()
  const older = f.read()
  await f.read().fail()
  await older.reply('Node-C')
  assert.equal(f.getState().activeProxy, 'Node-A')
  await f.read().reply('Node-B')
  assert.equal(f.getState().activeProxy, 'Node-B')
})

test('Windows push, selection and disconnect supersede outstanding reads', async () => {
  const f = fixture()
  let older = f.read()
  f.emit(C.EVENT_VPN_STATUS, { state: 'connected', activeProxy: 'Node-B' })
  await older.reply('Node-C')
  assert.equal(f.getState().activeProxy, 'Node-B')
  older = f.read()
  f.emit(C.EVENT_PROXY_CHANGED, 'SLAVE-AUTO')
  await older.reply('Node-C')
  assert.equal(f.getState().activeProxy, null)
  older = f.read()
  f.emit(C.EVENT_PROXY_CHANGED, 'Node-A')
  await older.reply('Node-C')
  assert.equal(f.getState().activeProxy, 'Node-A')
  older = f.read()
  await f.getState().setProxy('Node-B')
  await older.reply('Node-C')
  assert.deepEqual([f.getState().selectedProxy, f.getState().activeProxy], ['Node-B', 'Node-A'])
  older = f.read()
  await f.getState().disconnect()
  await older.reply('Node-A')
  await f.read().reply('Node-C')
  assert.deepEqual([f.getState().status.state, f.getState().activeProxy], ['disconnecting', null])
  f.emit(C.EVENT_VPN_STATUS, { state: 'disconnected' })
  assert.equal(f.getState().activeProxy, null)
  assert.deepEqual(f.calls.filter(([key]) => key !== C.VPN_GET_STATUS).map(([key]) => key),
    [C.VPN_SET_BALANCER_ENABLED, C.VPN_GET_BALANCER_STATE, C.VPN_SET_PROXY, C.VPN_DISCONNECT])
})

async function liveSelection(node, delayed = false) {
  const ui = fixture()
  const queued = []
  const send = (channel, data) => {
    if (delayed) queued.push(() => ui.emit(channel, data))
    else ui.emit(channel, data)
  }
  const main = await require('./manualRuntime.cjs')('Node-A', undefined, C, send)
  main.setDashboardYaml('proxies:\n  - {name: ' + node + ', type: ss, server: fixture.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  const { registerVpnHandlers } = load('main/ipc/handlers/vpn.handler.ts', {
    '../../../shared/ipc/channels': channels,
    '../../../shared/ipc/schemas': {},
    '../../../shared/ipc/types': {
      okResult: data => ({ ok: true, data }),
      errResult: (code, message) => ({ ok: false, error: { code, message } }),
    },
    '../registry': {
      handleIpc: (channel, _, handler) => ui.handlersByChannel.set(channel, handler),
      services: { resolve: () => main.service, has: () => true },
    },
    '@slave-vpn/shared': {}, zod: require('zod'),
  })
  registerVpnHandlers()
  return { ui, main, flush: () => queued.forEach(send => send()) }
}

for (const page of [true, false]) {
  for (const delayed of [false, true]) {
    test('missing Node-B uses AUTO without reporting a switch, page=' + page + ' delayed=' + delayed, async t => {
      const { ui, main, flush } = await liveSelection('Node-A', delayed)
      await ui.view(page).clickNode('Node-B')
      t.diagnostic(JSON.stringify({ desired: main.settings.selectedProxy, selected: ui.getState().selectedProxy, notices: ui.notices }))
      assert.equal(main.settings.selectedProxy, 'SLAVE-AUTO')
      assert.equal(main.manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
      assert.notEqual(ui.getState().selectedProxy, 'Node-B')
      flush()
      assert.equal(ui.getState().selectedProxy, 'SLAVE-AUTO')
      assert.equal(ui.notices.length, 1)
      assert.notEqual(ui.notices[0].type, 'success')
      assert.equal(ui.calls.filter(([c]) => c === C.VPN_SET_PROXY).length, 1)
    })
  }
  test('confirmed manual click applies Node-B, page=' + page, async () => {
    const { ui, main } = await liveSelection('Node-B')
    await ui.view(page).clickNode('Node-B')
    assert.equal(main.manager.getCurrentProfile().selectedProxy, 'Node-B')
    assert.equal(ui.getState().selectedProxy, 'Node-B')
    assert.equal(ui.notices[0].type, 'success')
  })
}

test('failed connect after offline selection has no success toast', async () => {
  const ui = fixture(false, 'manual', 'disconnected')
  ui.handlersByChannel.set(C.VPN_CONNECT, () => ({ ok: false, error: { code: 'FAILED', message: 'Fixture failure' } }))
  await ui.view(true).clickNode('Node-B')
  assert.equal(ui.getState().status.state, 'error')
  assert.equal(ui.calls.filter(([c]) => c === C.VPN_CONNECT).length, 1)
  assert.ok(!ui.notices.some(n => n.type === 'success'))
  assert.match(ui.view(true).html, /Не удалось подключиться/)
})

for (const newer of ['disconnect', 'Node-C']) {
  test('late manual acknowledgement after ' + newer, async () => {
    const ui = fixture()
    const old = Promise.withResolvers()
    ui.handlersByChannel.set(C.VPN_SET_PROXY, data => data.proxyName === 'Node-B' ? old.promise : { ok: true })
    await ui.view(true).clickNode('Node-B')
    assert.ok(ui.calls.some(([c]) => c === C.VPN_SET_PROXY))
    if (newer === 'disconnect') await ui.getState().disconnect()
    else await ui.getState().setProxy(newer)
    old.resolve({ ok: true })
    await tick()
    assert.equal(ui.getState().selectedProxy, newer === 'disconnect' ? 'Node-A' : newer)
    assert.ok(!ui.notices.some(n => n.type === 'success'))
  })
}

test('empty aggregate rejects the choice and restores the previous intent', async () => {
  const { ui, main } = await liveSelection('Node-B')
  main.service.fetchSubscriptionYaml = async () => ({ yaml: 'proxies: []', proxyCount: 0, source: 'aggregator' })
  await ui.view(true).clickNode('Node-B')
  assert.equal(ui.notices[0].type, 'error')
  assert.equal(main.settings.selectedProxy, 'Node-A')
  assert.equal(main.manager.getCurrentProfile().selectedProxy, 'Node-A')
  assert.equal(ui.getState().selectedProxy, 'Node-A')
  assert.equal(main.applied.length, 1)
})

test('manual click requires confirmation that desktop recommendations are disabled', async () => {
  const ui = fixture()
  ui.handlersByChannel.set(C.VPN_GET_BALANCER_STATE, () => ({ ok: true, data: { enabled: true } }))
  await ui.view().clickNode('Node-B')
  assert.equal(ui.notices[0].type, 'error')
  assert.equal(ui.calls.some(([c]) => c === C.VPN_SET_PROXY), false)
})

test('disconnect while awaiting balancer acknowledgement prevents selection and connect', async () => {
  const ui = fixture()
  const gate = Promise.withResolvers()
  ui.handlersByChannel.set(C.VPN_SET_BALANCER_ENABLED, () => gate.promise)
  await ui.view(true).clickNode('Node-B')
  await ui.getState().disconnect()
  gate.resolve({ ok: true })
  await tick()
  assert.deepEqual(ui.calls.map(([c]) => c), [C.VPN_SET_BALANCER_ENABLED, C.VPN_DISCONNECT])
  assert.equal(ui.notices.length, 0)
})

test('late success after a newer fallback cannot restore the old target', async () => {
  const ui = fixture()
  const gate = Promise.withResolvers()
  ui.handlersByChannel.set(C.VPN_SET_PROXY, () => gate.promise)
  await ui.view().clickNode('Node-B')
  ui.emit(C.EVENT_PROXY_CHANGED, 'SLAVE-AUTO')
  gate.resolve({ ok: true })
  await tick()
  assert.equal(ui.getState().selectedProxy, 'SLAVE-AUTO')
  assert.equal(ui.notices.length, 0)
})

test('offline settings rejection prevents connection', async () => {
  const ui = fixture(false, 'manual', 'disconnected')
  ui.handlersByChannel.set(C.SETTINGS_SET, () => ({ ok: false, error: { code: 'FAILED', message: 'Fixture rejection' } }))
  await ui.view(true).clickNode('Node-B')
  assert.equal(ui.getState().selectedProxy, 'Node-A')
  assert.equal(ui.calls.some(([c]) => c === C.VPN_CONNECT), false)
  assert.equal(ui.notices[0].type, 'error')
})

test('IPC timeout does not retry or report a later acknowledgement as success', async () => {
  const timers = new Set()
  const ui = fixture(false, 'manual', 'connected', {
    setTimeout(fn) { timers.add(fn); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  const gate = Promise.withResolvers()
  ui.handlersByChannel.set(C.VPN_SET_PROXY, () => gate.promise)
  await ui.view(true).clickNode('Node-B')
  assert.equal(timers.size, 1)
  for (const timeout of timers) timeout()
  await tick()
  gate.resolve({ ok: true })
  await tick()
  assert.equal(ui.notices.length, 1)
  assert.equal(ui.notices[0].type, 'error')
  assert.equal(ui.calls.filter(([c]) => c === C.VPN_SET_PROXY).length, 1)
  assert.equal(ui.getState().selectedProxy, 'Node-A')
})

test('service cannot report success for a profile that was never published', async () => {
  const { ui, main } = await liveSelection('Node-B')
  main.service.applyDesiredProfile = async () => {}
  await ui.view(true).clickNode('Node-B')
  assert.equal(main.settings.selectedProxy, 'Node-A')
  assert.equal(ui.getState().activeProxy, 'Node-A')
  assert.equal(ui.notices[0].type, 'error')
})

test('Android manual choice retains its original bridge and notification', async () => {
  const ui = fixture(true)
  await ui.view(true).clickNode('Node-B')
  assert.deepEqual(ui.calls, [[C.VPN_SET_PROXY, { proxyName: 'Node-B' }]])
  assert.equal(ui.getState().selectedProxy, 'Node-B')
  assert.equal(ui.notices[0].type, 'success')
})

test('late committed selection cannot revert a newer Windows acknowledgement', async () => {
  const { ui, main, flush } = await liveSelection('Node-B', true)
  await ui.view(true).clickNode('Node-B')
  const old = main.service.getStatus()
  main.setDashboardYaml('proxies:\n  - {name: Node-C, type: ss, server: fixture.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  await ui.getState().setProxy('Node-C')
  assert.equal(ui.getState().selectedProxy, 'Node-C')
  assert.equal(ui.getState().activeProxy, 'Node-C')
  assert.equal(ui.getState().status.activeProxy, 'Node-C')
  flush()
  ui.emit(C.EVENT_VPN_STATUS, old)
  assert.equal(ui.getState().selectedProxy, 'Node-C')
  assert.equal(ui.getState().activeProxy, 'Node-C')
})

test('late pre-commit status cannot undo a confirmed active node', async () => {
  const { ui, main } = await liveSelection('Node-B')
  const yaml = node => 'proxies:\n  - {name: ' + node + ', type: ss, server: fixture.test, port: 443, cipher: aes-128-gcm, password: synthetic}'
  main.setDashboardYaml(yaml('Node-A'))
  await main.service.setSelectedProxy('Node-A')
  assert.equal(ui.getState().activeProxy, 'Node-A')
  main.setDashboardYaml(yaml('Node-B'))
  const entered = Promise.withResolvers()
  const gate = Promise.withResolvers()
  main.engine.updateProfile = async profile => {
    entered.resolve()
    await gate.promise
    main.applied.push(profile)
    return 'hot'
  }
  await ui.view(true).clickNode('Node-B')
  await entered.promise
  const stale = main.service.getStatus()
  gate.resolve()
  await tick()
  const committed = main.service.getStatus()
  assert.equal(main.manager.getCurrentProfile().selectedProxy, 'Node-B')
  assert.equal(ui.getState().activeProxy, 'Node-B')
  assert.equal(ui.getState().selectedProxy, 'Node-B')
  assert.equal(stale.activeProxy, 'Node-A')
  ui.emit(C.EVENT_VPN_STATUS, stale)
  assert.ok(committed.selection.sequence > stale.selection.sequence)
  assert.equal(ui.getState().activeProxy, 'Node-B')
})

test('old unversioned leaf event cannot rewrite confirmed Windows target', async () => {
  const { ui, main } = await liveSelection('Node-B')
  await ui.view(true).clickNode('Node-B')
  assert.equal(main.manager.getCurrentProfile().selectedProxy, 'Node-B')
  ui.emit(C.EVENT_PROXY_CHANGED, 'Node-A')
  assert.equal(ui.getState().selectedProxy, 'Node-B')
  assert.equal(ui.getState().activeProxy, 'Node-B')
})

test('disconnect during fallback persistence does not keep an abandoned AUTO', async () => {
  const { ui, main } = await liveSelection('Node-A')
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const prior = main.service.setSettings
  main.service.setSettings = async patch => {
    if (patch.selectedProxy === 'SLAVE-AUTO') {
      entered.resolve()
      await gate.promise
    }
    await prior(patch)
  }
  await ui.view(true).clickNode('Node-B')
  await entered.promise
  assert.equal(main.manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
  await main.service.disconnect()
  ui.emit(C.EVENT_VPN_STATUS, main.service.getStatus())
  main.service.runPreflight = async () => {}
  const reconnect = main.service.connect()
  await tick()
  assert.equal(main.manager.getCurrentProfile(), null)
  gate.resolve()
  await reconnect
  assert.ok(ui.notices.every(n => n.type !== 'success'))
  assert.equal(main.settings.selectedProxy, 'Node-A')
  assert.equal(main.manager.getCurrentProfile().selectedProxy, 'Node-A')
})

for (const acceptB of [false, true]) {
  test('failed C restores the last applied target, B accepted=' + acceptB, async () => {
    const { ui, main } = await liveSelection('Node-B')
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const apply = main.engine.updateProfile
    main.engine.updateProfile = async profile => {
      if (profile.selectedProxy === 'Node-B') {
        entered.resolve()
        await gate.promise
        if (!acceptB) throw Error('B rejected')
      }
      if (profile.selectedProxy === 'Node-C') throw Error('C rejected')
      return apply(profile)
    }
    await ui.view(true).clickNode('Node-B')
    await entered.promise
    main.setDashboardYaml('proxies:\n  - {name: Node-C, type: ss, server: fixture.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
    const failed = assert.rejects(ui.getState().setProxy('Node-C'), /C rejected/)
    await tick()
    assert.equal(main.settings.selectedProxy, 'Node-C')
    gate.resolve()
    await failed
    await tick()
    const target = acceptB ? 'Node-B' : 'Node-A'
    assert.equal(main.manager.getCurrentProfile().selectedProxy, target)
    assert.equal(main.settings.selectedProxy, target)
    assert.ok(ui.notices.every(n => n.type !== 'success'))
    assert.equal(ui.getState().selectedProxy, target)
    if (acceptB) assert.equal(ui.getState().activeProxy, target)
  })
}

for (const cancel of [false, true]) {
  test('applied fallback AUTO, rejected successor, disconnect during reconciliation=' + cancel, async () => {
    const { ui, main } = await liveSelection('Node-A')
    await main.service.setSelectedProxy('Node-A')
    const firstWrite = Promise.withResolvers()
    const release = Promise.withResolvers()
    const reconcile = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const save = main.service.setSettings
    let writes = 0
    main.service.setSettings = async patch => {
      if (patch.selectedProxy === 'SLAVE-AUTO') {
        if (++writes === 1) {
          firstWrite.resolve()
          await release.promise
        } else if (cancel) {
          reconcile.resolve()
          await finish.promise
        }
      }
      await save(patch)
    }
    const apply = main.engine.updateProfile
    main.engine.updateProfile = async profile => {
      if (profile.selectedProxy === 'Node-C') throw Error('C rejected')
      return apply(profile)
    }
    await ui.view(true).clickNode('Node-B')
    await firstWrite.promise
    assert.equal(main.manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
    main.setDashboardYaml('proxies:\n  - {name: Node-A, type: ss}\n  - {name: Node-C, type: ss}')
    const request = ui.getState().setProxy('Node-C')
    const result = cancel ? request : assert.rejects(request, /C rejected/)
    await tick()
    release.resolve()
    if (cancel) {
      await reconcile.promise
      await main.service.disconnect()
      // The fixture engine does not emit a state change on stop.
      ui.emit(C.EVENT_VPN_STATUS, main.service.getStatus())
      finish.resolve()
    }
    if (cancel) assert.equal(await result, 'superseded')
    else await result
    await tick()
    const expected = cancel ? 'Node-A' : 'SLAVE-AUTO'
    assert.equal(main.settings.selectedProxy, expected)
    assert.equal(ui.getState().selectedProxy, expected)
    assert.equal(ui.getState().activeProxy, null)
    assert.ok(ui.notices.every(n => n.type !== 'success'))
    if (!cancel) {
      assert.equal(main.manager.getCurrentProfile().selectedProxy, expected)
      await main.service.disconnect()
    }
    main.service.runPreflight = async () => {}
    await main.service.connect()
    assert.equal(main.manager.getCurrentProfile().selectedProxy, expected)
  })
}

for (const next of ['observe', 'disconnect', 'Node-A', 'SLAVE-AUTO']) {
  test('recovered AUTO publishes only a current controller observation before ' + next, async t => {
    const { ui, main } = await liveSelection('Node-A')
    await main.service.setSelectedProxy('Node-A')
    const saving = Promise.withResolvers()
    const release = Promise.withResolvers()
    const save = main.service.setSettings
    main.service.setSettings = async patch => {
      if (patch.selectedProxy === 'SLAVE-AUTO') {
        saving.resolve()
        await release.promise
      }
      await save(patch)
    }
    const apply = main.engine.updateProfile
    main.engine.updateProfile = async profile => {
      if (profile.selectedProxy === 'Node-C') throw Error('C rejected')
      return apply(profile)
    }
    await ui.view(true).clickNode('Node-B')
    await saving.promise
    main.setDashboardYaml('proxies:\n  - {name: Node-A, type: ss}\n  - {name: Node-C, type: ss}')
    main.service.apiSecret = 'synthetic'
    const probes = []
    t.mock.method(globalThis, 'fetch', async () => {
      const probe = Promise.withResolvers()
      probes.push(probe)
      return { ok: true, json: () => probe.promise }
    })
    const failure = assert.rejects(ui.getState().setProxy('Node-C'), /C rejected/)
    await tick()
    release.resolve()
    await failure
    await tick()
    assert.equal(probes.length, 1)
    assert.equal(ui.getState().selectedProxy, 'SLAVE-AUTO')
    assert.equal(ui.getState().activeProxy, null)

    if (next === 'disconnect') {
      await main.service.disconnect()
      ui.emit(C.EVENT_VPN_STATUS, main.service.getStatus())
    } else if (next !== 'observe') {
      assert.equal(await ui.getState().setProxy(next), 'applied')
      if (next === 'SLAVE-AUTO') {
        assert.equal(probes.length, 2)
        probes[1].resolve({ now: 'Node-A' })
        await tick()
      }
    }
    const before = ui.events.length
    probes[0].resolve({ now: 'Node-C' })
    await tick()
    if (next !== 'observe') assert.equal(ui.events.length, before)
    const active = next === 'observe' ? 'Node-C' : next === 'disconnect' ? null : 'Node-A'
    const target = next === 'Node-A' ? next : 'SLAVE-AUTO'
    assert.equal(main.service.getStatus().activeProxy ?? null, active)
    assert.equal(ui.getState().activeProxy, active)
    assert.equal(main.settings.selectedProxy, target)
    assert.equal(ui.getState().selectedProxy, target)
    assert.ok(ui.notices.every(n => n.type !== 'success'))
  })
}

test('a stopped manual probe cannot publish state into the restarted Windows service', async () => {
  const f = fixture()
  f.service.configure(['Node-A'])
  await f.service.setEnabled(true)
  const pending = f.service.probeAll()
  await tick()
  f.service.stop()
  f.service.configure(['Node-B'])
  await f.service.setEnabled(true)
  const before = f.events.length
  await f.finish()
  await pending
  const publications = f.events.slice(before)
  assert.deepEqual(publications.map(([channel, state]) => [channel, state.currentBest]),
    [[C.EVENT_BALANCER_STATE, 'Node-B']])
  assert.deepEqual(f.service.getState().nodes.map(n => n.name), ['Node-B'])
})

test('late enable cannot rearm a stopped service after delayed name lookup', async () => {
  const f = fixture()
  const lookup = Promise.withResolvers()
  f.service.configure([])
  f.service.setProxyNamesProvider(() => lookup.promise)
  const enabling = f.service.setEnabled(true)
  f.service.stop()
  const before = f.events.length
  lookup.resolve(['Node-A'])
  await enabling
  await f.finish()
  assert.equal(f.events.length, before)
  assert.deepEqual(f.service.getState().nodes, [])
})

test('new disable owns the Windows settings after an older enable returns', async t => {
  const f = fixture()
  const lookup = Promise.withResolvers()
  f.service.configure([])
  f.service.setProxyNamesProvider(() => lookup.promise)
  const persisted = []
  const handlers = new Map()
  const { registerBalancerHandlers } = load('main/ipc/handlers/balancer.handler.ts', {
    '../../../shared/ipc/channels': channels,
    zod: require('zod'),
    '../../../shared/ipc/types': {okResult:data=>({ok:true,data}),errResult:(code,message)=>({ok:false,code,message})},
    '../registry': { handleIpc: (name, _schema, handler) => handlers.set(name,handler) },
    '../../services/NodeBalancerService': {getNodeBalancerService: () => f.service},
    '../../services/runtimeApiSecret': { getRuntimeApiSecret: () => 'synthetic' },
    '../../services/SettingsStore': {getSettingsStore: () => ({
      patch: async ({balancerEnabled}) => {persisted.push(balancerEnabled)}
    })},
    '../../../shared/ipc/schemas': {},
    '@slave-vpn/shared': {VPN:{MIHOMO_API_PORT:0}},
  })
  registerBalancerHandlers()
  const toggle = handlers.get(C.VPN_SET_BALANCER_ENABLED)
  const older = toggle({enabled:true})
  const newer = await toggle({enabled:false})
  assert.equal(newer.ok,true)
  const before = f.events.length
  assert.deepEqual(persisted,[false])
  lookup.resolve(['Node-A'])
  const oldResult = await older
  await f.finish()
  const result = {enabled:f.service.getState().enabled, lateEvents:f.events.length-before, persisted, oldResult}
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(persisted,[false])
  assert.equal(result.enabled,false)
  assert.equal(result.lateEvents,0)
})

// Exercise the registered IPC handler and the actual tray action without starting Electron.
function toggleFixture(write = async () => {}) {
  const f = fixture()
  const persisted = [], paints = [], handlers = new Map()
  const settings = { patch({ balancerEnabled }) {
    persisted.push(balancerEnabled)
    return write(balancerEnabled)
  }}
  load('main/ipc/handlers/balancer.handler.ts', {
    '../../../shared/ipc/channels': channels,
    zod: require('zod'),
    '../../../shared/ipc/types': load('shared/ipc/types.ts'),
    '../registry': { handleIpc: (name, _schema, handler) => handlers.set(name, handler) },
    '../../services/NodeBalancerService': { getNodeBalancerService: () => f.service },
    '../../services/runtimeApiSecret': { getRuntimeApiSecret: () => 'synthetic' },
    '../../services/SettingsStore': { getSettingsStore: () => settings },
    '../../../shared/ipc/schemas': {},
    '@slave-vpn/shared': { VPN: { MIHOMO_API_PORT: 0 } },
  }).registerBalancerHandlers()
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/bootstrap.ts'), 'utf8')
  const tree = ts.createSourceFile('bootstrap.ts', source, ts.ScriptTarget.Latest, true)
  const actions = []
  function find(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'setTrayActions') {
      actions.push(...node.arguments[0].properties.filter(p => p.name?.getText(tree) === 'setBalancerEnabled'))
    }
    ts.forEachChild(node, find)
  }
  find(tree)
  assert.equal(actions.length, 1)
  const action = ts.transpile('const toggle = ' + actions[0].initializer.getText(tree),
    { target: ts.ScriptTarget.ES2022 })
  const tray = new Function('balancer', 'settings', 'updateTrayBalancer', action + '\nreturn toggle')(
    f.service, settings, value => paints.push(value))
  return { ...f, persisted, paints, tray, ipc: enabled => handlers.get(C.VPN_SET_BALANCER_ENABLED)({ enabled }) }
}

test('toggle ownership: late tray lookup cannot write or repaint after IPC disable', async () => {
  const f = toggleFixture()
  const lookup = Promise.withResolvers()
  f.service.configure([])
  f.service.setProxyNamesProvider(() => lookup.promise)
  const old = f.tray(true)
  assert.equal((await f.ipc(false)).ok, true)
  lookup.resolve(['Node-A'])
  await old
  assert.deepEqual(f.persisted, [false])
  assert.deepEqual(f.paints, [])
  assert.equal(f.service.getState().enabled, false)
  await f.finish()
})

test('toggle ownership: enable/disable/enable keeps the newest same-value tray choice', async () => {
  const f = toggleFixture()
  const lookup = Promise.withResolvers()
  f.service.configure([])
  f.service.setProxyNamesProvider(() => lookup.promise)
  const old = f.ipc(true)
  await f.tray(false)
  f.service.configure(['Node-B'])
  await f.tray(true)
  lookup.resolve(['Node-A'])
  const result = await old
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'BALANCER_SUPERSEDED')
  assert.deepEqual(f.persisted, [false, true])
  assert.deepEqual(f.paints, [false, true])
  await f.finish()
  assert.equal(f.service.getState().currentBest, 'Node-B')
})

for (const reject of [false, true]) {
  test('toggle ownership: superseded IPC persistence, reject=' + reject, async () => {
    const disk = Promise.withResolvers()
    const f = toggleFixture(value => value ? Promise.resolve() : disk.promise)
    const old = f.ipc(false)
    await tick()
    assert.deepEqual(f.persisted, [false])
    await f.tray(true)
    if (reject) disk.reject(new Error('old write failed'))
    else disk.resolve()
    const result = await old
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'BALANCER_SUPERSEDED')
    assert.deepEqual(f.persisted, [false, true])
    assert.deepEqual(f.paints, [true])
    await f.finish()
  })
}

test('toggle ownership: delayed tray acknowledgement cannot repaint over disable', async () => {
  const disk = Promise.withResolvers()
  const f = toggleFixture(value => value ? disk.promise : Promise.resolve())
  const old = f.tray(true)
  await tick()
  const current = f.ipc(false)
  disk.resolve()
  await old
  assert.equal((await current).ok, true)
  assert.deepEqual(f.persisted, [true, false])
  assert.deepEqual(f.paints, [])
  await f.finish()
})

test('toggle ownership: current persistence rejection reaches IPC and tray', async () => {
  const f = toggleFixture(async () => { throw new Error('disk failed') })
  const result = await f.ipc(false)
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'BALANCER_ERROR')
  await assert.rejects(f.tray(true), /disk failed/)
  assert.deepEqual(f.paints, [])
  await f.finish()
})

for (const mode of ['manual', 'auto']) {
  test(mode + ': periodic round withdraws failed advice without changing the connection', async t => {
    let sample = name => name === 'Node-B' ? 5 : 250
    const f = fixture(false, mode, 'connected', {}, name => sample(name))
    t.after(() => f.service.stop())
    const target = mode === 'manual' ? 'Node-A' : 'SLAVE-AUTO'
    const state = () => f.getState().balancerState
    const published = () => f.events.filter(([c]) => c === C.EVENT_BALANCER_STATE)
      .map(([, value]) => value.currentBest)
    const round = async () => {
      await f.service.measure()
      await tick()
    }
    await f.service.setEnabled(true)
    await f.finish()
    checkRows(f)
    f.events.length = 0

    const before = state().nodes
    sample = () => { throw Error('no measurement') }
    await round()
    assert.deepEqual(f.service.getState().nodes, before)
    assert.deepEqual(published(), [])

    sample = () => null
    await round()
    assert.deepEqual({
      best: f.service.getState().currentBest,
      published: published(),
      store: state().currentBest,
      empty: f.view().html.includes('Нет рекомендации'),
    }, { best: null, published: [null], store: null, empty: true })
    assert.deepEqual(state().nodes.map(n => n.latencyMs), [null, null])
    assert.match(f.view().row('Node-A'), /активен/i)
    await round()
    assert.deepEqual(published(), [null])

    sample = name => name === 'Node-B' ? 5 : null
    await round()
    assert.deepEqual(published(), [null, 'Node-B'])
    checkRows(f)
    const late = Promise.withResolvers()
    sample = () => late.promise
    const pending = round()
    await tick()
    sample = name => name === 'Node-B' ? 5 : null
    f.service.configure(['Node-A', 'Node-B'])
    await tick()
    checkRows(f)
    const priorEvents = published()
    late.resolve(null)
    await pending
    assert.deepEqual(published(), priorEvents)
    checkRows(f)
    assert.deepEqual([f.getState().selectedProxy, f.getState().activeProxy], [target, 'Node-A'])
    assert.deepEqual(f.events.filter(([c]) => c === C.EVENT_PROXY_CHANGED), [])
    assert.deepEqual(f.calls, [])
  })
}
