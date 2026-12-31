const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')

const windows = path.resolve(__dirname, '..')
const req = require
const ts = req('typescript')
const tick = () => new Promise(resolve => setImmediate(resolve))

function load(relative, imports = {}, globals = {}) {
  const file = path.join(windows, 'src', relative)
  let source = fs.readFileSync(file, 'utf8')
  if (relative === 'renderer/src/App.tsx') source += '\nexport { Bootstrap }\n'
  const { outputText } = ts.transpileModule(source, { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
  } })
  const exports = {}
  new Function('exports', 'require', ...Object.keys(globals), outputText)(exports, id => {
    assert.ok(Object.hasOwn(imports, id), 'Unexpected dependency ' + id)
    return imports[id]
  }, ...Object.values(globals))
  return exports
}

function fixture({ autoConnect = false, hold, mobile = false } = {}) {
  const channels = load('shared/ipc/channels.ts')
  const C = channels.IpcChannel
  const ipc = new EventEmitter()
  const window = {}
  const calls = []
  const pending = []
  const waiting = []
  const heldChannel = { list: C.VPN_GET_PROXY_LIST, settings: C.SETTINGS_GET, connect: C.VPN_CONNECT }[hold]
  ipc.invoke = async channel => {
    calls.push(channel)
    if (channel === heldChannel) {
      const deferred = Promise.withResolvers()
      waiting.push(deferred)
      return deferred.promise
    }
    if (channel === C.VPN_GET_STATUS) {
      const read = Promise.withResolvers()
      pending.push(read)
      return read.promise
    }
    if (channel === C.VPN_GET_PROXY_LIST) return { ok: true, data: [{ name: 'Node-A' }] }
    if (channel === C.SETTINGS_GET) return { ok: true, data: { autoConnect } }
    if (channel === C.VPN_CONNECT || channel === C.VPN_DISCONNECT) return { ok: true, data: undefined }
    throw Error('Unexpected channel ' + channel)
  }
  load('preload/index.ts', {
    electron: { ipcRenderer: ipc, contextBridge: { exposeInMainWorld: (key, value) => { window[key] = value } } },
    '../shared/ipc/channels': channels,
  }, { console: { log() {} } })
  const api = load('renderer/src/lib/api/ipc-adapter.ts', {}, { window })
  const { useVpnStore } = load('renderer/src/stores/vpn.store.ts', {
    zustand: req('zustand'), 'zustand/middleware': req('zustand/middleware'),
    '@slave-vpn/shared': { INITIAL_VPN_STATUS: { state: 'disconnected' }, EMPTY_TRAFFIC_STATS: {} },
    '../lib/api': api, '../lib/platform': { IS_MOBILE: mobile },
    './connection-target': load('renderer/src/stores/connection-target.ts'),
  })
  let bootstrapping = false
  let effects = []
  const noop = () => {}
  const subscribe = () => noop
  const { Bootstrap } = load('renderer/src/App.tsx', {
    react: { useState: initial => [initial, noop], useEffect: effect => effects.push(effect) },
    'react/jsx-runtime': req('react/jsx-runtime'),
    '@tanstack/react-query': {}, './lib/query-client': {},
    './lib/api': { events: { ...api.events, onNotification: subscribe } },
    './router/AppRouter': {},
    './stores/auth.store': { useAuthStore: () => ({ isBootstrapping: bootstrapping, subscribeToAuthEvents: subscribe }) },
    './stores/vpn.store': { useVpnStore: Object.assign(() => useVpnStore.getState(), { getState: useVpnStore.getState }) },
    './stores/ui.store': { useUIStore: () => ({ notify: noop }) },
    './stores/diagnostics.store': { useDiagnosticsStore: () => ({ subscribeToEvents: subscribe }) },
    './hooks/useDeepLinkImport': { useDeepLinkImport: noop },
    './components/ui/spinner': { Spinner: noop },
  })
  function renderBootstrap(value) {
    bootstrapping = value
    effects = []
    Bootstrap({ children: null })
    assert.equal(effects.length, 2)
    // Invoke the application effect that owns the VPN subscription. The separate
    // auth effect and 30 s timer are outside the status lifecycle under test.
    return effects[1]()
  }
  return {
    C, calls, pending, waiting, renderBootstrap, state: useVpnStore.getState, subscribe: useVpnStore.subscribe,
    push: status => ipc.emit(C.EVENT_VPN_STATUS, {}, status),
    listeners: () => ipc.listenerCount(C.EVENT_VPN_STATUS),
  }
}

test('retired Bootstrap read cannot commit while the replacement effect waits for auth', async t => {
  const f = fixture()
  const cleanup = f.renderBootstrap(false)
  const [retired] = f.pending
  assert.ok(retired)
  assert.equal(f.listeners(), 1)
  cleanup()
  assert.equal(f.renderBootstrap(true), undefined)
  assert.equal(f.listeners(), 0)
  f.push({ state: 'disconnected' })
  retired.resolve({ ok: true, data: { state: 'connected', activeProxy: 'Node-A' } })
  await tick()
  const seen = { state: f.state().status.state, activeProxy: f.state().activeProxy, calls: [...f.calls] }
  t.diagnostic(JSON.stringify(seen))
  assert.deepEqual(seen, {
    state: 'disconnected', activeProxy: null, calls: [f.C.VPN_GET_STATUS],
  })
})

test('old Bootstrap read stays retired when replacement starts before it resolves', async () => {
  const f = fixture()
  const cleanup = f.renderBootstrap(false)
  cleanup()
  const cleanupReplacement = f.renderBootstrap(false)
  const [old, fresh] = f.pending
  try {
    fresh.resolve({ ok: true, data: { state: 'connected', activeProxy: 'Node-B' } })
    await tick()
    old.resolve({ ok: true, data: { state: 'connected', activeProxy: 'Node-A' } })
    await tick()
    assert.equal(f.state().activeProxy, 'Node-B')
  } finally { cleanupReplacement() }
})

test('retired Bootstrap cannot issue connect while current Bootstrap still reads live state', async t => {
  const f = fixture({ autoConnect: true })
  const cleanup = f.renderBootstrap(false)
  cleanup()
  const cleanupReplacement = f.renderBootstrap(false)
  const [retired, current] = f.pending
  try {
    retired.resolve({ ok: true, data: { state: 'connected', activeProxy: 'Node-A' } })
    await tick()
    const beforeFresh = { calls: [...f.calls], state: f.state().status.state }
    t.diagnostic(JSON.stringify(beforeFresh))
    current.resolve({ ok: true, data: { state: 'connected', activeProxy: 'Node-B' } })
    await tick()
    assert.equal(f.state().activeProxy, 'Node-B')
    assert.deepEqual(beforeFresh, {
      calls: [f.C.VPN_GET_STATUS, f.C.VPN_GET_STATUS],
      state: 'disconnected',
    })
  } finally { cleanupReplacement() }
})

async function settleStatus(f, i, state, activeProxy) {
  f.pending[i].resolve({ ok: true, data: { state, activeProxy } })
  await tick()
}

for (const mobile of [false, true]) {
  for (const stage of ['list', 'settings']) {
    test('cleanup during ' + stage + ' retires writes and commands, mobile=' + mobile, async () => {
      const f = fixture({ mobile, autoConnect: true, hold: stage })
      const cleanup = f.renderBootstrap(false)
      await settleStatus(f, 0, 'disconnected')
      assert.equal(f.waiting.length, 1)
      cleanup()
      const current = f.renderBootstrap(false)
      try {
        const before = f.state()
        const calls = [...f.calls]
        f.waiting[0].resolve({ ok: true, data: stage === 'list' ? [{ name: 'Old' }] : { autoConnect: true } })
        await tick()
        const untouched = f.state() === before
        const seen = [...f.calls]
        await settleStatus(f, 1, 'disconnected')
        assert.equal(f.waiting.length, 2)
        f.waiting[1].resolve({ ok: true, data: stage === 'list' ? [{ name: 'Fresh' }] : { autoConnect: true } })
        await tick()
        assert.ok(untouched)
        assert.deepEqual(seen, calls)
        assert.equal(f.calls.filter(c => c === f.C.VPN_CONNECT).length, 1)
        assert.equal(f.state().status.state, 'connecting')
        if (stage === 'list') assert.deepEqual(f.state().proxyList, [{ name: 'Fresh' }])
      } finally { current() }
    })
  }
}

test('rejected pending auto-connect cannot overwrite a replacement status', async () => {
  const f = fixture({ autoConnect: true, hold: 'connect' })
  const cleanup = f.renderBootstrap(false)
  await settleStatus(f, 0, 'disconnected')
  assert.equal(f.waiting.length, 1)
  cleanup()
  const current = f.renderBootstrap(false)
  try {
    await settleStatus(f, 1, 'connected', 'Node-B')
    const before = f.state()
    f.waiting[0].resolve({ ok: false, error: { code: 'FAILED', message: 'Retired fixture' } })
    await tick()
    assert.equal(f.state().status.state, 'connected')
    assert.equal(f.state().activeProxy, 'Node-B')
    assert.equal(before, f.state())
    assert.equal(f.calls.filter(c => c === f.C.VPN_CONNECT).length, 1)
  } finally { current() }
})

test('failed replacement read and failed old connect must leave a retryable state', async t => {
  const f = fixture({ hold: 'connect', autoConnect: true })
  const cleanup = f.renderBootstrap(false)
  await settleStatus(f, 0, 'disconnected')
  assert.equal(f.waiting.length, 1)
  assert.equal(f.state().status.state, 'connecting')

  cleanup()
  const current = f.renderBootstrap(false)
  try {
    assert.equal(f.pending.length, 2)
    f.pending[1].resolve({ ok: false, error: {
      code: 'UNAVAILABLE', message: 'Fixture: status read failed',
    } })
    await tick()
    assert.equal(f.calls.filter(channel => channel === f.C.SETTINGS_GET).length, 2)
    assert.equal(f.state().status.state, 'connecting')

    f.waiting[0].resolve({ ok: false, error: {
      code: 'FAILED', message: 'Fixture: connect failed before starting the engine',
    } })
    await tick()
    const seen = {
      state: f.state().status.state, activeProxy: f.state().activeProxy, calls: [...f.calls],
    }
    t.diagnostic(JSON.stringify(seen))
    assert.equal(f.calls.filter(channel => channel === f.C.VPN_CONNECT).length, 1)
    assert.equal(seen.state, 'error')
    assert.equal(f.state().connectionStartedAt, null)
  } finally { current() }
})

for (const replacement of ['connecting', 'disconnecting', 'disconnected', 'second attempt']) {
  test('late failure respects ' + replacement, async () => {
    const f = fixture({ autoConnect: true, hold: 'connect' })
    const cleanup = f.renderBootstrap(false)
    await settleStatus(f, 0, 'disconnected')
    assert.equal(f.waiting.length, 1)
    cleanup()
    const current = f.renderBootstrap(false)
    try {
      if (replacement === 'second attempt') {
        await settleStatus(f, 1, 'disconnected')
        assert.equal(f.waiting.length, 2)
        assert.equal(f.state().status.state, 'connecting')
      } else {
        f.push({ state: replacement })
        assert.equal(f.state().status.state, replacement)
      }
      const before = f.state()
      f.waiting[0].resolve({ ok: false, error: { code: 'FAILED', message: 'Old command' } })
      await tick()
      assert.equal(f.state(), before)
      assert.equal(f.waiting.length, replacement === 'second attempt' ? 2 : 1)
      if (f.waiting[1]) f.waiting[1].resolve({ ok: true, data: undefined })
    } finally {
      current()
      f.pending[1].resolve({ ok: true, data: { state: 'disconnected' } })
      await tick()
    }
  })
}

test('synchronous cleanup before dispatch restores the unissued attempt', async () => {
  const f = fixture({ autoConnect: true })
  const cleanup = f.renderBootstrap(false)
  const stop = f.subscribe(s => {
    if (s.status.state === 'connecting') cleanup()
  })
  try {
    await settleStatus(f, 0, 'disconnected')
    assert.equal(f.calls.includes(f.C.SETTINGS_GET), true)
    assert.equal(f.calls.includes(f.C.VPN_CONNECT), false)
    assert.equal(f.state().status.state, 'disconnected')
    assert.equal(f.state().connectionStartedAt, null)
  } finally { stop() }
})
