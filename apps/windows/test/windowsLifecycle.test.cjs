const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

// Load the production service with explicit platform seams. No Electron app,
// credentials, subscription network, or user settings are accessed by these tests.
function loadService(relative, mocks) {
  const filename = path.resolve(__dirname, '../src/main', relative)
  const mod = new Module(filename, module)
  mod.filename = filename
  mod.paths = Module._nodeModulePaths(path.dirname(filename))
  const nativeRequire = mod.require.bind(mod)
  mod.require = name => {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (name.startsWith('.')) throw new Error(`Unmocked platform dependency: ${name}`)
    return nativeRequire(name)
  }
  mod._compile(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText, filename)
  return mod.exports
}
const logger = { info() {}, warn() {}, error() {} }
async function recoveryFixture(t) {
  const { RuntimeManager } = require('@slave-vpn/runtime')
  const { EventEmitter } = require('node:events')
  const events = new EventEmitter()
  let state = 'idle'; let starts = 0; let restarts = 0
  const emitState = next => { state = next; events.emit('stateChanged', { state }) }
  const engine = { initialize: async () => {},
    on: (name, fn) => { events.on(name, fn); return () => events.off(name, fn) },
    getState: () => state,
    start: async () => { starts++; emitState('running') },
    stop: async () => emitState('idle'),
    restart: async () => { restarts++; emitState('running') },
  }
  const manager = new RuntimeManager(() => engine, { autoReconnect: false })
  await manager.initialize('mihomo', {})
  const { RecoveryCoordinator } = loadService('services/RecoveryCoordinator.ts', {
    '../../shared/ipc/channels': { IpcChannel: {} }, '../window': { sendToRenderer() {} },
    '../logger': { getLogger: () => logger },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const coordinator = new RecoveryCoordinator(manager)
  t.after(() => coordinator.dispose())
  const p = { subscriptionYaml: 'proxies: []', vpnMode: 'blocked', generatorSettings: {} }
  coordinator.setConnectFn(() => manager.connect(p))
  await manager.connect(p)
  return { manager, coordinator, engine, events, emitState,
    counts: () => ({ starts, restarts }) }
}
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
test('Windows TUN health requires an active adapter rather than only wintun.dll', () => {
  const load = interfaces => loadService('runtime/WindowsMihomoEngine.ts', {
    os: { networkInterfaces: () => interfaces },
    '../services/GeoUpdaterService': { getGeoUpdaterService: () => { throw new Error('unused') } },
  }).checkNetworkAdapterAvailable('Mihomo')
  assert.equal(load({ Mihomo: [{ internal: false }] }), true)
  assert.equal(load({ Mihomo: [] }), false)
  assert.equal(load({}), false)
})

test('Windows TUN hook matches only the configured engine adapter', async t => {
  t.mock.method(console, 'log', () => {})
  let interfaces = {}
  const { createWindowsEngineConfig } = loadService('runtime/WindowsMihomoEngine.ts', {
    fs: { existsSync: () => false },
    os: { networkInterfaces: () => interfaces },
    '../services/GeoUpdaterService': { getGeoUpdaterService: () => null },
  })
  const hook = kind => createWindowsEngineConfig('fixture', '', kind).tunHooks
  const mihomo = hook('mihomo')
  const singbox = hook('singbox')
  for (const [name, expected, other] of [
    ['Mihomo', mihomo, singbox], ['slave-tun', singbox, mihomo],
  ]) {
    interfaces = { [name.toUpperCase()]: [{ internal: false }] }
    assert.equal(await expected.checkTunAvailability(), true, name)
    assert.equal(await other.checkTunAvailability(), false, name)
    interfaces = { [name]: [{ internal: true }] }
    assert.equal(await expected.checkTunAvailability(), false)
    interfaces = {}
    assert.equal(await expected.checkTunAvailability(), false)
  }
  assert.equal(hook('xray'), undefined)
})

test('renderer distinguishes disabled TUN from missing adapter and API failure', () => {
  const { deriveConnectionHealth } = loadService('../renderer/src/lib/health.ts', {})
  const sample = { processAlive: true, apiResponding: true, connectivityOk: true,
    dnsOk: true, trafficActive: false, tunAvailable: null, checkedAt: 1 }
  assert.equal(deriveConnectionHealth(sample).state, 'healthy')
  assert.equal(deriveConnectionHealth(sample).tunAvailable, null)
  assert.equal(deriveConnectionHealth({ ...sample, tunAvailable: false }).state, 'tunnel_unstable')
  assert.equal(deriveConnectionHealth({ ...sample, apiResponding: false }).state, 'provider_unreachable')
})
test('explicit disconnect cancels coordinator recovery from error', async t => {
  const f = await recoveryFixture(t)
  f.emitState('error')
  await f.manager.disconnect()
  t.mock.timers.tick(2000); await flush()
  assert.deepEqual(f.counts(), { starts: 1, restarts: 0 })
})
test('Windows crash has one recovery owner, not two restart paths', async t => {
  const f = await recoveryFixture(t)
  f.events.emit('stopped', { reason: 'crashed' }); f.emitState('crashed')
  t.mock.timers.tick(2000); await flush()
  assert.deepEqual(f.counts(), { starts: 2, restarts: 0 })
})
test('disposed coordinator ignores later engine errors', async t => {
  const f = await recoveryFixture(t)
  f.coordinator.dispose(); f.emitState('error')
  t.mock.timers.tick(2000); await flush()
  assert.deepEqual(f.counts(), { starts: 1, restarts: 0 })
})
test('failed recovery retries with backoff and stops after explicit disconnect', async t => {
  const f = await recoveryFixture(t); let attempts = 0
  f.coordinator.setConnectFn(async () => { attempts++; throw new Error('synthetic failure') })
  f.emitState('error'); t.mock.timers.tick(1000); await flush()
  assert.equal(attempts, 1)
  t.mock.timers.tick(1999); await flush(); assert.equal(attempts, 1)
  t.mock.timers.tick(1); await flush(); assert.equal(attempts, 2)
  await f.manager.disconnect(); t.mock.timers.tick(30000); await flush()
  assert.equal(attempts, 2)
})
test('late rejected recovery cannot rearm after dispose', async t => {
  const f = await recoveryFixture(t); let reject; let attempts = 0
  f.coordinator.setConnectFn(() => { attempts++; return new Promise((_, r) => { reject = r }) })
  f.emitState('error'); t.mock.timers.tick(1000); await flush()
  f.coordinator.dispose(); reject(new Error('synthetic failure')); await flush()
  t.mock.timers.tick(30000); await flush(); assert.equal(attempts, 1)
})

test('exhausted recovery cannot be restarted by duplicate error events', async t => {
  const f = await recoveryFixture(t); let attempts = 0
  f.coordinator.setConnectFn(async () => { attempts++; throw new Error('synthetic failure') })
  f.emitState('error')
  for (const delay of [1000, 2000, 4000, 8000, 16000]) {
    t.mock.timers.tick(delay); await flush()
  }
  assert.equal(attempts, 5)
  f.emitState('error'); t.mock.timers.tick(32000); await flush()
  assert.equal(attempts, 5)
})

test('failed start releases the manager queue and recovery reaches running', async t => {
  const f = await recoveryFixture(t)
  await f.manager.disconnect()
  const start = f.engine.start; let fail = true
  f.engine.start = async p => {
    if (fail) { fail = false; f.emitState('error'); throw new Error('synthetic startup failure') }
    await start(p)
  }
  const p = { subscriptionYaml: 'proxies: []', vpnMode: 'blocked', generatorSettings: {} }
  await assert.rejects(f.manager.connect(p), /startup failure/)
  assert.equal(f.manager.isConnectionDesired(), true)
  t.mock.timers.tick(1000); await flush()
  assert.equal(f.manager.getState(), 'running')
  assert.deepEqual(f.counts(), { starts: 2, restarts: 0 })
})

test('duplicate failed-state events during recovery do not start another cycle', async t => {
  const f = await recoveryFixture(t); let release; let attempts = 0
  f.coordinator.setConnectFn(() => { attempts++; return new Promise(resolve => { release = resolve }) })
  f.emitState('crashed'); t.mock.timers.tick(1000); await flush()
  f.emitState('error'); f.emitState('crashed'); t.mock.timers.tick(32000); await flush()
  assert.equal(attempts, 1)
  f.emitState('running'); release(); await flush()
})

test('late crash after explicit disconnect does not re-enable connection desire', async t => {
  const f = await recoveryFixture(t)
  await f.manager.disconnect()
  f.events.emit('stopped', { reason: 'crashed' }); f.emitState('crashed')
  t.mock.timers.tick(32000); await flush()
  assert.equal(f.manager.isConnectionDesired(), false)
  assert.deepEqual(f.counts(), { starts: 1, restarts: 0 })
})
function aggregatorFixture(options = {}) {
  let fetches = 0
  let failed = false
  const entries = [{ id: 'one', name: 'Example', type: 'subscription-url', enabled: true }]
  const store = {
    list: () => entries.map(e => ({ ...e })), getInput: id => entries.find(e => e.id === id)?.input ?? 'https://example.test/sub',
    getById: id => entries.find(e => e.id === id), recordFetch() {},
  }
  class Source {
    constructor(input) { this.input = input }
    async fetchYaml() {
      fetches++
      if (options.beforeFetch) await options.beforeFetch()
      if (failed) throw new Error('network unavailable')
      if (options.sourceYaml) return options.sourceYaml(this.input)
      return 'proxies:\n  - {name: Test, type: ss, server: example.test, port: 443, cipher: aes-128-gcm, password: synthetic}'
    }
    invalidateCache() {}
  }
  const { SubscriptionAggregatorService } = loadService('services/SubscriptionAggregatorService.ts', {
    './SubscriptionStore': { getSubscriptionStore: () => store },
    './SettingsStore': { getSettingsStore: () => ({ get: () => '' }) },
    './impl/ConfigSourceService': { getConfigSourceService: () => options.cabinet ?? ({ getMeta: () => null }) },
    './impl/sources/SubscriptionUrlSource': { SubscriptionUrlSource: Source },
    './impl/sources/SingleProxySource': {}, './impl/sources/RemnawaveKeySource': {},
    '../logger': { getLogger: () => logger },
  })
  return { aggregator: new SubscriptionAggregatorService(), fetches: () => fetches,
    fail: () => { failed = true }, entries }
}
test('concurrent snapshot consumers fetch one source once', async () => {
  const f = aggregatorFixture()
  const snapshots = await Promise.all(Array.from({ length: 4 }, () => f.aggregator.getSnapshotOrFetch()))
  assert.equal(f.fetches(), 1)
  assert.equal(new Set(snapshots.map(s => s.hash)).size, 1)
})
test('scheduled refresh followed by consumption does not download source again', async () => {
  const f = aggregatorFixture()
  const initial = await f.aggregator.getSnapshotOrFetch()
  await f.aggregator.refreshOne('one')
  const next = await f.aggregator.getSnapshotOrFetch()
  assert.equal(f.fetches(), 2)
  assert.equal(initial.revision, next.revision)
  assert.equal(initial.hash, next.hash)
})
test('failed refresh preserves last-known-good source nodes', async () => {
  const f = aggregatorFixture()
  await f.aggregator.getSnapshotOrFetch(); f.fail()
  await f.aggregator.refreshOne('one')
  const snapshot = await f.aggregator.getSnapshotOrFetch()
  assert.equal(snapshot.totalProxies, 1)
  assert.equal(snapshot.warnings.length, 1)
})
const runtimeFixture = require('./manualRuntime.cjs')

test('dashboard proxy list uses the same aggregated projection as Mihomo', async () => {
  const f = await runtimeFixture('Manual')
  f.setDashboardYaml('proxies:\n  - {name: One, type: ss, server: aggregate.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  f.setLegacyEntries([
    { id: '1', name: 'One', server: 'legacy.test', port: 443, proxyProtocol: 'ss' },
    { id: '2', name: 'One', server: 'legacy.test', port: 443, proxyProtocol: 'ss' },
  ])
  const list = await f.service.getProxyList()
  assert.equal(list.length, 1)
  assert.equal(list[0].server, 'aggregate.test')
  assert.equal(f.legacyReads(), 0)
})

test('actual service connect uses freshness and preserves latest mode and selection during resolution', async () => {
  const f = await runtimeFixture('Manual')
  await f.service.disconnect()
  f.service.runPreflight = async () => {}
  let release; let entered
  const started = new Promise(r => { entered = r })
  const gate = new Promise(r => { release = r })
  f.service.fetchSubscriptionYaml = async fresh => {
    assert.equal(fresh, true); entered(); await gate
    return { yaml: 'proxies: []', proxyCount: 1, source: 'aggregator' }
  }
  const pending = f.service.connect()
  await started
  await f.service.setMode('full')
  f.settings.selectedProxy = 'Latest'
  release(); await pending
  assert.equal(f.manager.getCurrentProfile().vpnMode, 'full')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Latest')
})

test('Disconnect during the production resume handler cancels its pending reconnect', async () => {
  const f = await runtimeFixture('Manual')
  f.service.runPreflight = async () => {}
  let release; let entered
  const gate = new Promise(resolve => { release = resolve })
  const stopped = new Promise(resolve => { entered = resolve })
  const stop = f.engine.stop
  f.engine.stop = async () => { entered(); await gate; await stop() }
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/bootstrap.ts'), 'utf8')
  const handler = source.slice(source.indexOf('export async function triggerReconnect'))
  const compiled = ts.transpileModule(handler, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const exports = {}
  new Function('runtimeService', 'runtimeManager', 'getLogger', 'exports', compiled)(f.service, f.manager, () => logger, exports)
  const resume = exports.triggerReconnect()
  await stopped
  const disconnect = f.service.disconnect()
  release(); await Promise.all([resume, disconnect])
  assert.equal(f.manager.isConnectionDesired(), false)
  assert.equal(f.manager.getState(), 'idle')
  assert.equal(f.applied.length, 1)
})

test('duplicate resume events reconnect only once when no user cancels', async () => {
  const f = await runtimeFixture('Manual')
  f.service.runPreflight = async () => {}
  await Promise.all([f.service.reconnectAfterResume(), f.service.reconnectAfterResume()])
  assert.equal(f.manager.isConnectionDesired(), true)
  assert.equal(f.manager.getState(), 'running')
  assert.equal(f.applied.length, 2)
})

for (const action of ['stop', 'interval']) test(`scheduler ${action} during fetch does not publish or re-arm old job`, async t => {
  let release; let entered
  const started = new Promise(r => { entered = r })
  const gate = new Promise(r => { release = r })
  const entry = { id: 'one', enabled: true, autoUpdateMinutes: 5 }
  let notifications = 0
  const { SubscriptionScheduler } = loadService('services/SubscriptionScheduler.ts', {
    './SubscriptionStore': { getSubscriptionStore: () => ({ list: () => [entry], getById: () => entry }) },
    './SubscriptionAggregatorService': { getSubscriptionAggregator: () => ({ refreshOne: async () => { entered(); await gate } }) },
    '../logger': { getLogger: () => logger }, '../window': { sendToRenderer: () => { notifications++ } },
    '../../shared/ipc/channels': { IpcChannel: {} }, '../ipc/registry': { services: { has: () => false } },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scheduler = new SubscriptionScheduler()
  scheduler.start()
  assert.ok(scheduler.describe()[0].nextFireAt - Date.now() <= 30000)
  const pending = scheduler.runJob('one')
  await started
  if (action === 'stop') scheduler.stop()
  else { entry.autoUpdateMinutes = 10; scheduler.reconcile() }
  const expected = scheduler.describe()
  release(); await pending
  assert.deepEqual(scheduler.describe(), expected)
  if (action === 'interval') assert.equal(expected[0].intervalMinutes, 10)
  assert.equal(notifications, 0)
  scheduler.stop()
})

test('IPC validation logging includes correlation but excludes user payload and custom errors', async () => {
  const logs = []
  const { z } = require('zod')
  const { validated } = loadService('security/IpcValidator.ts', {
    '../../shared/ipc/types': { errResult: (code, message) => ({ code, message }) },
    '../logger': { getLogger: () => ({ warn: (...args) => logs.push(args) }) },
  })
  const handler = validated(z.string().refine(() => false, 'synthetic-sensitive-message'), async () => {
    throw new Error('must not run')
  }, 'test-channel')
  await handler({ senderFrame: { url: 'file:///synthetic.html' } }, 'synthetic-sensitive-payload')
  const output = JSON.stringify(logs)
  assert.ok(output.includes('test-channel'))
  assert.ok(output.includes('requestId'))
  assert.ok(!output.includes('synthetic-sensitive'))
})
test('IPC handler exception logging identifies channel with a privacy-safe cause', async () => {
  const logs = []
  const { z } = require('zod')
  const { validated } = loadService('security/IpcValidator.ts', {
    '../../shared/ipc/types': { errResult: (code, message) => ({ code, message }) },
    '../logger': { getLogger: () => ({ error: (...args) => logs.push(args) }) },
  })
  const handler = validated(z.string(), async () => {
    throw new TypeError('synthetic-secret-host.example/sub/synthetic-token')
  }, 'subscriptions-add')
  await handler({ senderFrame: { url: 'file:///synthetic.html' } }, 'valid')
  const output = JSON.stringify(logs)
  assert.ok(output.includes('subscriptions-add'))
  assert.ok(output.includes('TypeError'))
  assert.ok(output.includes('Unexpected handler data or state'))
  assert.ok(output.includes('requestId'))
  assert.ok(!output.includes('synthetic-secret'))
})
test('manual target survives immediate refresh with activeProxy null', async () => {
  const { service, manager, applied } = await runtimeFixture('Manual')
  await service.notifySubscriptionsChanged()
  assert.equal(manager.getCurrentProfile().selectedProxy, 'Manual')
  assert.equal(applied.length, 1)
})

test('reconnect refreshes after TTL, ordinary profile updates reuse snapshot', async () => {
  const f = aggregatorFixture()
  await f.aggregator.getSnapshotOrFetch(true)
  await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(f.fetches(), 1)
  f.aggregator.fetchedAt.set('one', Date.now() - 300001)
  await f.aggregator.getSnapshotOrFetch()
  assert.equal(f.fetches(), 1)
  await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(f.fetches(), 2)
})

test('cabinet source instance survives TTL and is fetched once per fresh snapshot', async () => {
  let creations = 0; let fetches = 0
  const f = aggregatorFixture({ cabinet: { getMeta: () => ({ displayName: 'Cabinet' }),
    createConfigSource: () => { creations++; return { fetchYaml: async () => { fetches++; return 'proxies: []' } } } } })
  await f.aggregator.getSnapshotOrFetch(true)
  await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(fetches, 1)
  f.aggregator.cabinetFetchedAt = Date.now() - 300001
  await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(fetches, 2)
  assert.equal(creations, 1)
})

test('legacy config source migrated into subscription store is fetched and aggregated once', async () => {
  let cabinetFetches = 0
  const identity = require('@slave-vpn/core').canonicalSubscriptionSource('subscription-url', 'https://example.test/sub')
  const f = aggregatorFixture({ cabinet: {
    getMeta: () => ({ displayName: 'Legacy' }),
    getCanonicalSourceIdentity: () => identity,
    createConfigSource: () => ({ fetchYaml: async () => { cabinetFetches++; return 'proxies: []' } }),
  } })
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 1)
  assert.equal(f.fetches(), 1)
  assert.equal(cabinetFetches, 0)
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['one'])
})

test('legacy config source becomes active when its migrated store copy is disabled', async () => {
  let cabinetFetches = 0
  const identity = require('@slave-vpn/core').canonicalSubscriptionSource('subscription-url', 'https://example.test/sub')
  const cabinetYaml = 'proxies:\n  - {name: Cabinet, type: ss, server: cabinet.test, port: 443, cipher: aes-128-gcm, password: synthetic}'
  const f = aggregatorFixture({ cabinet: {
    getMeta: () => ({ displayName: 'Legacy' }), getCanonicalSourceIdentity: () => identity,
    createConfigSource: () => ({ fetchYaml: async () => { cabinetFetches++; return cabinetYaml } }),
  } })
  await f.aggregator.getSnapshotOrFetch()
  f.entries[0].enabled = false
  f.aggregator.invalidateSnapshot()
  const snapshot = await f.aggregator.getSnapshotOrFetch()
  assert.equal(snapshot.totalProxies, 1)
  assert.equal(cabinetFetches, 1)
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__'])
})

test('rotated cabinet URL is ignored when an enabled explicit source uses the same host', async () => {
  let cabinetFetches = 0
  const f = aggregatorFixture({ cabinet: {
    getMeta: () => ({ type: 'subscription-url', displayName: 'Cabinet', urlDomain: 'sub.example.test' }),
    getCanonicalSourceIdentity: () => require('@slave-vpn/core').canonicalSubscriptionSource('subscription-url', 'https://sub.example.test/old'),
    createConfigSource: () => ({ fetchYaml: async () => { cabinetFetches++; return 'proxies: []' } }),
  } })
  f.entries[0].urlDomain = 'SUB.EXAMPLE.TEST'
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 1)
  assert.equal(cabinetFetches, 0)
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['one'])
})

test('explicit source from another host remains combined with cabinet nodes', async () => {
  let cabinetFetches = 0
  const cabinetYaml = 'proxies:\n  - {name: Cabinet, type: ss, server: cabinet.test, port: 443, cipher: aes-128-gcm, password: synthetic}'
  const f = aggregatorFixture({ cabinet: {
    getMeta: () => ({ type: 'subscription-url', displayName: 'Cabinet', urlDomain: 'sub.example.test' }),
    getCanonicalSourceIdentity: () => require('@slave-vpn/core').canonicalSubscriptionSource('subscription-url', 'https://sub.example.test/current'),
    createConfigSource: () => ({ fetchYaml: async () => { cabinetFetches++; return cabinetYaml } }),
  } })
  f.entries[0].urlDomain = 'external.example'
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 2)
  assert.equal(cabinetFetches, 1)
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__', 'one'])
})

test('rotated cabinet source supersedes a fully overlapping migrated source', async () => {
  let cabinetFetches = 0
  const currentYaml = [
    'proxies:',
    '  - {name: Shared, type: vless, server: shared.test, port: 443, uuid: 00000000-0000-4000-8000-000000000002, tls: true}',
    '  - {name: CurrentOnly, type: ss, server: current.test, port: 443, cipher: aes-128-gcm, password: current}',
  ].join('\n')
  const f = aggregatorFixture({
    sourceYaml: () => 'proxies:\n  - {name: Shared, type: vless, server: shared.test, port: 443, uuid: 00000000-0000-4000-8000-000000000001, tls: true}',
    cabinet: {
      getMeta: () => ({ displayName: 'Current cabinet' }),
      getCanonicalSourceIdentity: () => 'subscription-url:https://current.example/sub',
      createConfigSource: () => ({ fetchYaml: async () => { cabinetFetches++; return currentYaml } }),
    },
  })
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(cabinetFetches, 1)
  assert.equal(snapshot.totalProxies, 2)
  assert.ok(!snapshot.yaml.includes('Shared #2'))
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__'])
})

test('rotated cabinet source keeps a subscription with an independent node', async () => {
  const currentYaml = 'proxies:\n  - {name: Shared, type: vless, server: shared.test, port: 443, uuid: 00000000-0000-4000-8000-000000000002, tls: true}'
  const storedYaml = [
    'proxies:',
    '  - {name: Shared, type: vless, server: shared.test, port: 443, uuid: 00000000-0000-4000-8000-000000000001, tls: true}',
    '  - {name: Independent, type: ss, server: independent.test, port: 443, cipher: aes-128-gcm, password: independent}',
  ].join('\n')
  const f = aggregatorFixture({
    sourceYaml: () => storedYaml,
    cabinet: {
      getMeta: () => ({ displayName: 'Current cabinet' }),
      getCanonicalSourceIdentity: () => 'subscription-url:https://current.example/sub',
      createConfigSource: () => ({ fetchYaml: async () => currentYaml }),
    },
  })
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 3)
  assert.ok(snapshot.yaml.includes('Shared #2'))
  assert.ok(snapshot.yaml.includes('Independent'))
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__', 'one'])
})

test('cabinet endpoint rotation supersedes a complete multi-node name set', async () => {
  const currentYaml = [
    'proxies:',
    '  - {name: Slave-EE, type: vless, server: current-ee.test, port: 8443, uuid: 00000000-0000-4000-8000-000000000003, tls: true}',
    '  - {name: Slave-NL2, type: vless, server: current-nl.test, port: 8443, uuid: 00000000-0000-4000-8000-000000000004, tls: true}',
  ].join('\n')
  const storedYaml = [
    'proxies:',
    '  - {name: Slave-EE, type: vless, server: old-ee.test, port: 443, uuid: 00000000-0000-4000-8000-000000000001, tls: true}',
    '  - {name: Slave-NL2, type: vless, server: old-nl.test, port: 443, uuid: 00000000-0000-4000-8000-000000000002, tls: true}',
  ].join('\n')
  const f = aggregatorFixture({
    sourceYaml: () => storedYaml,
    cabinet: {
      getMeta: () => ({ displayName: 'Current cabinet' }),
      getCanonicalSourceIdentity: () => 'subscription-url:https://current.example/sub',
      createConfigSource: () => ({ fetchYaml: async () => currentYaml }),
    },
  })
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 2)
  assert.ok(!snapshot.yaml.includes('#2'))
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__'])
})

test('cabinet name overlap does not suppress a single independent node', async () => {
  const currentYaml = 'proxies:\n  - {name: Shared, type: vless, server: current.test, port: 443, uuid: 00000000-0000-4000-8000-000000000002, tls: true}'
  const f = aggregatorFixture({
    sourceYaml: () => 'proxies:\n  - {name: Shared, type: vless, server: independent.test, port: 8443, uuid: 00000000-0000-4000-8000-000000000001, tls: true}',
    cabinet: {
      getMeta: () => ({ displayName: 'Current cabinet' }),
      getCanonicalSourceIdentity: () => 'subscription-url:https://current.example/sub',
      createConfigSource: () => ({ fetchYaml: async () => currentYaml }),
    },
  })
  const snapshot = await f.aggregator.getSnapshotOrFetch(true)
  assert.equal(snapshot.totalProxies, 2)
  assert.ok(snapshot.yaml.includes('Shared #2'))
  assert.deepEqual(Object.keys(snapshot.perSubscription), ['__config-source__', 'one'])
})

test('disabled sources are skipped by manual refresh all and refresh one', async () => {
  const f = aggregatorFixture()
  f.entries.push({ ...f.entries[0], id: 'disabled', enabled: false })
  await f.aggregator.refreshAll()
  await f.aggregator.refreshOne('disabled')
  assert.equal(f.fetches(), 1)
})

test('removal during source fetch does not resurrect cached nodes', async () => {
  let release; let entered
  const started = new Promise(r => { entered = r })
  const gate = new Promise(r => { release = r })
  const f = aggregatorFixture({ beforeFetch: async () => { entered(); await gate } })
  const pending = f.aggregator.getSnapshotOrFetch()
  await started
  f.entries.length = 0
  f.aggregator.invalidate('one')
  release()
  await assert.rejects(pending, /No enabled subscriptions/)
  assert.equal(f.aggregator.cachedResults.has('one'), false)
})

test('older selection completion cannot overwrite newer user intent', async () => {
  const f = await runtimeFixture('Manual')
  let release, entered
  const started = new Promise(r => { entered = r })
  const gate = new Promise(r => { release = r })
  let count = 0
  const apply = f.service.applyDesiredProfile.bind(f.service)
  f.service.applyDesiredProfile = async reason => {
    await apply(reason)
    if (++count === 1) { entered(); await gate }
  }
  const older = f.service.setSelectedProxy('Older')
  await started
  assert.equal(await f.service.setSelectedProxy('Newer'), 'applied')
  release()
  assert.equal(await older, 'superseded')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Newer')
  assert.equal(f.settings.selectedProxy, 'Newer')
  assert.equal(f.service.activeProxy, 'Newer')
})

test('failed Windows selector change restores the persisted and applied target', async () => {
  const f = await runtimeFixture('Manual')
  f.engine.updateProfile = async () => { throw new Error('synthetic selector rejection') }
  await assert.rejects(f.service.setSelectedProxy('Rejected'), /selector rejection/)
  assert.equal(f.settings.selectedProxy, 'Manual')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Manual')
  assert.equal(f.service.activeProxy, null)
})

for (const change of ['disconnect', 'selection']) {
  test(`active discovery ignores response after ${change}`, async t => {
    const f = await runtimeFixture('Manual')
    f.service.apiSecret = 'synthetic'
    let release; let entered
    const started = new Promise(r => { entered = r })
    const gate = new Promise(r => { release = r })
    t.mock.method(globalThis, 'fetch', async () => {
      entered(); await gate
      return { ok: true, json: async () => ({ now: 'Stale' }) }
    })
    const pending = f.service.refreshActiveProxy()
    await started
    if (change === 'disconnect') ++f.service.connectionEpoch
    else ++f.service.selectionRevision
    release(); await pending
    assert.equal(f.service.activeProxy, null)
  })
}
test('AUTO desired target is never replaced by observed leaf', async () => {
  const { service, manager, applied } = await runtimeFixture('SLAVE-AUTO')
  service.activeProxy = 'Observed leaf'
  await service.notifySubscriptionsChanged()
  assert.equal(manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
  assert.equal(applied.length, 1)
})
test('mode change replaces a removed saved proxy with AUTO and persists the fallback', async () => {
  const f = await runtimeFixture('Removed node')
  f.setDashboardYaml('proxies:\n  - {name: Available node, type: ss, server: available.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  await f.service.setMode('full')
  assert.equal(f.settings.selectedProxy, 'SLAVE-AUTO')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
  assert.equal(f.manager.getCurrentProfile().vpnMode, 'full')
})
test('mode change preserves a saved proxy still present in the aggregate', async () => {
  const f = await runtimeFixture('Available node')
  f.setDashboardYaml('proxies:\n  - {name: Available node, type: ss, server: available.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  await f.service.setMode('full')
  assert.equal(f.settings.selectedProxy, 'Available node')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Available node')
})
test('connect persists AUTO when the saved proxy disappeared while disconnected', async () => {
  const f = await runtimeFixture('Removed node')
  await f.service.disconnect()
  f.service.runPreflight = async () => {}
  f.setDashboardYaml('proxies:\n  - {name: Available node, type: ss, server: available.test, port: 443, cipher: aes-128-gcm, password: synthetic}')
  await f.service.connect()
  assert.equal(f.settings.selectedProxy, 'SLAVE-AUTO')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
})
for (const change of ['disconnect', 'selection']) test(`connectivity snapshot is discarded after ${change} during HTTP`, async t => {
  const f = await runtimeFixture('Manual'); f.service.apiSecret = 'synthetic'
  f.engine.getHealth = () => ({ checkedAt: 1, apiResponding: true, connectivityOk: true })
  let release; let entered
  const started = new Promise(r => { entered = r }); const gate = new Promise(r => { release = r })
  t.mock.method(globalThis, 'fetch', async () => { entered(); await gate; return { ok: true, json: async () => ({ now: 'Stale', all: ['Stale'] }) } })
  const pending = f.service.getConnectivity(); await started
  if (change === 'disconnect') await f.service.disconnect()
  else await f.service.setSelectedProxy('Newer')
  release(); assert.equal(await pending, null)
})
test('concurrent real service mode, selection and refresh converge to latest desired profile', async () => {
  const f = await runtimeFixture('Manual'); let release; let entered; let calls = 0
  const started = new Promise(r => { entered = r }); const gate = new Promise(r => { release = r })
  f.engine.updateProfile = async p => { f.applied.push(p); if (++calls === 1) { entered(); await gate } return 'hot' }
  const mode = f.service.setMode('full'); await started
  const selection = f.service.setSelectedProxy('Latest')
  const refresh = f.service.notifySubscriptionsChanged('synthetic-refresh')
  release(); await Promise.all([mode, selection, refresh])
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Latest')
  assert.equal(f.manager.getCurrentProfile().vpnMode, 'full')
  assert.equal(calls, 2)
})

test('URL source uses real loopback HTTP validators, 304 and offline last-good fallback', async t => {
  const http = require('node:http')
  const requests = []; let mode = 'valid'
  const yaml = 'proxies:\n  - {name: Synthetic, type: hysteria2, server: example.test, port: 443, password: synthetic}'
  const server = http.createServer((req, res) => {
    requests.push(req.headers)
    if (mode === 'offline') { req.socket.destroy(); return }
    if (mode === '304') { res.writeHead(304); res.end(); return }
    res.writeHead(200, { ETag: '"fixture-v1"', 'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT' })
    res.end(mode === 'invalid' ? '<html>invalid synthetic subscription</html>' : yaml)
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const { SubscriptionUrlSource } = loadService('services/impl/sources/SubscriptionUrlSource.ts', {
    './subscriptionHeaders': { buildSubscriptionHeaders: ua => ({ 'User-Agent': ua }) },
    '../../../logger': { getLogger: () => logger },
  })
  const source = new SubscriptionUrlSource(`http://127.0.0.1:${server.address().port}/synthetic`)
  const first = await source.fetchYaml()
  assert.equal(source.getCachedProxyCount(), 1)
  assert.equal(requests.length, 2)
  assert.equal(requests[1]['user-agent'], 'v2rayNG/1.8.5')
  await source.fetchYaml(); assert.equal(requests.length, 2)
  mode = '304'; source.invalidateCache()
  assert.equal(await source.fetchYaml(), first)
  assert.equal(requests.length, 3)
  assert.equal(requests[2]['if-none-match'], '"fixture-v1"')
  assert.equal(requests[2]['if-modified-since'], 'Mon, 01 Jan 2024 00:00:00 GMT')
  mode = 'invalid'; source.invalidateCache(); assert.equal(await source.fetchYaml(), first)
  mode = 'offline'; source.invalidateCache(); assert.equal(await source.fetchYaml(), first)
  assert.equal(source.getCachedProxyCount(), 1)
})

for (const mutation of ['replace', 'disable', 'reorder']) {
  test(`${mutation} during fetch publishes only current subscription projection`, async () => {
    let release; let entered
    const started = new Promise(r => { entered = r }); const gate = new Promise(r => { release = r })
    const f = aggregatorFixture({ beforeFetch: async () => { entered(); await gate },
      sourceYaml: input => `proxies:\n  - {name: ${input.endsWith('new') ? 'New' : 'Old'}, type: ss, server: ${input.endsWith('new') ? 'new' : 'old'}.test, port: 443, cipher: aes-128-gcm, password: synthetic}` })
    f.entries.push({ ...f.entries[0], id: 'two', input: 'https://example.test/new' })
    const pending = f.aggregator.getSnapshotOrFetch(); await started
    if (mutation === 'replace') { f.entries[0].input = 'https://example.test/new'; f.aggregator.invalidate('one') }
    if (mutation === 'disable') { f.entries[0].enabled = false; f.aggregator.invalidateSnapshot() }
    if (mutation === 'reorder') { f.entries.reverse(); f.aggregator.invalidateSnapshot() }
    release(); const result = await pending
    const { parseProxiesFromYaml } = require('@slave-vpn/config')
    const proxies = parseProxiesFromYaml(result.yaml)
    assert.equal(proxies[0].server, 'new.test')
    assert.equal(proxies.length, mutation === 'reorder' ? 2 : 1)
  })
}
test('cabinet replacement during fetch discards old cabinet nodes and instance', async () => {
  let release; let entered; let version = 'Old'; let creations = 0
  const started = new Promise(r => { entered = r }); const gate = new Promise(r => { release = r })
  const f = aggregatorFixture({ cabinet: { getMeta: () => ({ displayName: version }), createConfigSource: () => {
    creations++; const captured = version
    return { fetchYaml: async () => { entered(); await gate
      return `proxies:\n  - {name: ${captured}, type: ss, server: ${captured.toLowerCase()}.test, port: 443, cipher: aes-128-gcm, password: synthetic}` } }
  } } })
  const pending = f.aggregator.getSnapshotOrFetch(); await started
  version = 'New'; f.aggregator.invalidateConfigSource(); release()
  const result = await pending
  assert.ok(result.yaml.includes('new.test')); assert.ok(!result.yaml.includes('old.test'))
  assert.equal(creations, 2)
})

async function persistedRuntimeFixture(t) {
  const { SettingsStore, createDefaultSettings, SETTINGS_STORAGE_KEY } = require('@slave-vpn/core')
  const os = require('node:os')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'slave-p31-runtime-'))
  t.after(() => {
    const resolved = path.resolve(directory)
    assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep))
    assert.ok(path.basename(resolved).startsWith('slave-p31-runtime-'))
    fs.rmSync(resolved, {recursive:true,force:true})
  })
  const { JsonFileStorageAdapter } = loadService('services/JsonFileStorageAdapter.ts', {})
  const adapter = new JsonFileStorageAdapter(path.join(directory, 'settings.json'), SETTINGS_STORAGE_KEY)
  const save = adapter.set.bind(adapter)
  let release, fail = false, gate = null
  adapter.set = async (...args) => {
    if (gate) await gate
    if (fail) throw new Error('synthetic disk failure')
    return save(...args)
  }
  const store = new SettingsStore(adapter, createDefaultSettings({ selectedProxy:'Manual',notificationsEnabled:false }))
  await store.load()
  const f = await runtimeFixture('Manual', store)
  return {...f,store,hold() {gate=new Promise(r=>{release=r})},release() {gate=null;release()},fail(value) {fail=value}}
}

test('async settings gate blocks mode apply and refresh until disk completes', async t => {
  const f = await persistedRuntimeFixture(t); f.hold()
  const mode = f.service.setMode('full')
  const refresh = f.service.notifySubscriptionsChanged()
  await flush(); assert.equal(f.applied.length, 1)
  f.release(); await Promise.all([mode,refresh])
  assert.equal(f.applied.at(-1).vpnMode, 'full')
})

test('failed settings write rejects command and blocks refresh until successful retry', async t => {
  const f = await persistedRuntimeFixture(t); f.fail(true)
  await assert.rejects(f.service.setSelectedProxy('SLAVE-AUTO'), /synthetic disk failure/)
  await f.service.notifySubscriptionsChanged()
  assert.equal(f.applied.length, 1)
  await assert.rejects(f.service.notifySubscriptionsChanged('profile-apply'), /synthetic disk failure/)
  f.fail(false); await f.service.setSelectedProxy('Manual-2')
  assert.equal(f.applied.at(-1).selectedProxy, 'Manual-2')
})

test('disconnect during selection persistence prevents engine mutation after write', async t => {
  const f = await persistedRuntimeFixture(t); f.hold()
  const selection = f.service.setSelectedProxy('SLAVE-AUTO')
  await flush(); await f.service.disconnect(); f.release(); await selection
  assert.equal(f.applied.length, 1)
  assert.equal(f.manager.getState(), 'idle')
})

test('concurrent mode selection and refresh converge on last persisted intent', async t => {
  const f = await persistedRuntimeFixture(t); f.hold()
  const work = [f.service.setMode('full'), f.service.setSelectedProxy('Old'),
    f.service.setMode('split'), f.service.setSelectedProxy('SLAVE-AUTO'), f.service.notifySubscriptionsChanged()]
  await flush(); assert.equal(f.applied.length, 1)
  f.release(); await Promise.all(work)
  assert.equal(f.applied.at(-1).vpnMode, 'split')
  assert.equal(f.applied.at(-1).selectedProxy, 'SLAVE-AUTO')
  assert.ok(f.applied.slice(1).every(p=>p.vpnMode==='split' && p.selectedProxy==='SLAVE-AUTO'))
})

test('a write begun during subscription resolution is awaited before profile composition', async t => {
  const f = await persistedRuntimeFixture(t)
  let resume, entered
  const fetched = new Promise(r=>{entered=r})
  f.service.fetchSubscriptionYaml = async () => {entered(); await new Promise(r=>{resume=r}); return {yaml:'proxies: []',proxyCount:1,source:'aggregator'}}
  const refresh = f.service.notifySubscriptionsChanged()
  await fetched; f.hold()
  const patch = f.store.patch({selectedProxy:'SLAVE-AUTO'})
  resume(); await flush(); assert.equal(f.applied.length,1)
  f.release(); await Promise.all([refresh,patch])
  assert.equal(f.applied.at(-1).selectedProxy,'SLAVE-AUTO')
})

test('connect waits for settings and rechecks disconnect after persistence', async t => {
  const f = await persistedRuntimeFixture(t); await f.service.disconnect()
  f.service.runPreflight=async()=>{}
  f.hold(); const patch=f.store.patch({vpnMode:'full'})
  const connect=f.service.connect(); await flush()
  await f.service.disconnect(); f.release(); await Promise.all([patch,connect])
  assert.equal(f.applied.length,1)
  assert.equal(f.manager.getState(),'idle')
})

test('profile handler does not publish or mark applied after runtime failure', async t => {
  const f = await persistedRuntimeFixture(t)
  const handlers = new Map(); let marked = 0; let published = 0
  const profile = { id:'synthetic',name:'Synthetic',snapshot:{vpnMode:'full'} }
  f.service.resolveAndApplyProfile = async () => { throw new Error('synthetic apply failure') }
  const { registerProfilesHandlers } = loadService('ipc/handlers/profiles.handler.ts', {
    '../../../shared/ipc/channels': {IpcChannel:{PROFILES_APPLY:'apply'}},
    '../../../shared/ipc/types': {okResult:data=>({ok:true,data}),errResult:(code,message)=>({ok:false,code,message})},
    '../../../shared/ipc/schemas': {EmptySchema:require('zod').z.object({})},
    '../registry':{handleIpc:(channel,_schema,fn)=>handlers.set(channel,fn),services:{has:()=>true,resolve:()=>f.service}},
    '../../services/ProfileStore':{getProfileStore:()=>({getById:()=>profile,markApplied:()=>{marked++;return profile},list:()=>[profile],getActiveId:()=>null})},
    '../../services/SettingsStore':{getSettingsStore:()=>f.store},
    '../../window':{sendToRenderer:()=>{published++}},'../../logger':{getLogger:()=>logger},
  })
  registerProfilesHandlers()
  const result=await handlers.get('apply')({id:'synthetic',hotReload:true})
  assert.equal(result.ok,false); assert.equal(marked,0); assert.equal(published,0)
  assert.equal(f.store.get('vpnMode'),'full') // Persistence is not rolled back by an apply failure.
})

test('escaped proxy URI pasted as subscription URL is stored as a canonical single proxy', async () => {
  const handlers = new Map()
  const added = []
  const validated = []
  const channels = {
    SUBSCRIPTIONS_LIST: 'subscriptions:list',
    SUBSCRIPTIONS_ADD: 'subscriptions:add',
    SUBSCRIPTIONS_REMOVE: 'subscriptions:remove',
    SUBSCRIPTIONS_REORDER: 'subscriptions:reorder',
    SUBSCRIPTIONS_UPDATE: 'subscriptions:update',
    SUBSCRIPTIONS_REFRESH: 'subscriptions:refresh',
    SUBSCRIPTIONS_REFRESH_ALL: 'subscriptions:refresh-all',
    SUBSCRIPTIONS_DETECT_CLIPBOARD: 'subscriptions:detect-clipboard',
    EVENT_SUBSCRIPTIONS_CHANGED: 'subscriptions:changed',
  }
  const store = {
    list: () => [],
    add: entry => { added.push(entry); return { created: true, entry: { id: 'synthetic', ...entry } } },
  }
  const aggregator = { invalidateSnapshot() {} }
  const scheduler = { reconcile() {} }
  const config = require('@slave-vpn/config')
  const escaped = String.raw`vless\://00000000-0000-4000-8000-000000000000\@node.example:11821?type=tcp&encryption=none&security=reality&pbk=Synthetic\_Key&fp=chrome&sni=www\.example.com&sid=a19c&spx=%2F&pqv=Synthetic\_Verify#EscapedNode`
  const { registerSubscriptionsHandlers } = loadService('ipc/handlers/subscriptions.handler.ts', {
    electron: { clipboard: { readText: () => escaped } },
    '../../../shared/ipc/channels': { IpcChannel: channels },
    '../../../shared/ipc/types': {
      okResult: data => ({ ok: true, data }),
      errResult: (code, message) => ({ ok: false, code, message }),
    },
    '../../../shared/ipc/schemas': { EmptySchema: require('zod').z.object({}) },
    '../registry': {
      handleIpc: (channel, _schema, handler) => handlers.set(channel, handler),
      services: { has: () => false, resolve: () => { throw new Error('unused') } },
    },
    '../../services/SubscriptionStore': { getSubscriptionStore: () => store },
    '../../services/impl/ConfigSourceService': {
      getConfigSourceService: () => ({
        validate: async (type, input) => {
          validated.push({ type, input })
          return { valid: true, displayName: 'Synthetic Reality', nodeCount: 1 }
        },
      }),
    },
    '../../services/SubscriptionAggregatorService': { getSubscriptionAggregator: () => aggregator },
    '../../services/SubscriptionScheduler': { getSubscriptionScheduler: () => scheduler },
    '../../services/impl/sources/SingleProxySource': { parseProxyLink: config.parseProxyUri },
    '../../logger': { getLogger: () => logger },
    '../../window': { sendToRenderer() {} },
  })

  registerSubscriptionsHandlers()
  const detected = await handlers.get(channels.SUBSCRIPTIONS_DETECT_CLIPBOARD)({})
  assert.equal(detected.ok, true)
  assert.equal(detected.data.found, true)
  assert.equal(detected.data.input.includes('\\'), false)

  const result = await handlers.get(channels.SUBSCRIPTIONS_ADD)({
    type: 'subscription-url',
    input: escaped,
  })
  assert.equal(result.ok, true)
  assert.equal(validated[0].type, 'single-proxy')
  assert.equal(added[0].type, 'single-proxy')
  assert.equal(added[0].rawInput.includes('\\'), false)
})

for (const action of ['refresh','connect','mode','selection']) {
  test(`settlement-window patch cannot leak optimistic settings into ${action}`, async t => {
    const f = await persistedRuntimeFixture(t)
    if(action==='connect'){await f.service.disconnect();f.service.runPreflight=async()=>{}}
    const original=f.service.waitForSettings
    let calls=0,write
    // refresh/connect read twice; mode/selection also read after their own write.
    const boundary=(action==='mode'||action==='selection')?3:2
    f.service.waitForSettings=async()=>{
      const snapshot=await original()
      if(++calls===boundary) queueMicrotask(()=>{
        f.hold()
        write=f.store.patch({selectedProxy:'UNSAVED',vpnMode:'split',utlsFingerprint:'firefox',splitProcessList:['unsaved.exe']})
      })
      return snapshot
    }
    try {
      if(action==='connect')await f.service.connect()
      else if(action==='mode')await f.service.setMode('full')
      else if(action==='selection')await f.service.setSelectedProxy('SLAVE-AUTO')
      else await f.service.notifySubscriptionsChanged()
      assert.ok(write,'fixture reached exact promise-settlement boundary')
      assert.notEqual(f.applied.at(-1).selectedProxy,'UNSAVED')
      assert.notEqual(f.applied.at(-1).utlsFingerprint,'firefox')
      assert.notEqual(f.applied.at(-1).vpnMode,'split')
      assert.equal(f.store.get('selectedProxy'),'UNSAVED')
    } finally {if(write){f.release();await write}}
  })
}

test('routing composition uses explicit snapshot without reading optimistic singleton', () => {
  const {createDefaultSettings}=require('@slave-vpn/core')
  const {RoutingScenarioService}=loadService('services/RoutingScenarioService.ts',{
    './SettingsStore':{getSettingsStore:()=>{throw new Error('unexpected live store read')}},
    '../logger':{getLogger:()=>logger},
  })
  const service=new RoutingScenarioService()
  const saved=createDefaultSettings({enabledScenarios:['ai-services'],customRoutingRules:[]})
  const policy=service.composePolicyForMode('custom',saved)
  assert.ok(policy)
})

test('disconnect drains the cancelled selection before the next connect reads it', async t => {
  const f = await persistedRuntimeFixture(t)
  f.service.runPreflight = async () => {}
  f.hold()
  const pending = f.service.setSelectedProxy('Node-B')
  await flush()
  assert.equal(f.store.get('selectedProxy'), 'Node-B')
  await f.service.disconnect()
  const next = f.service.connect()
  await flush()
  assert.equal(f.applied.length, 1)
  f.release()
  assert.equal(await pending, 'superseded')
  await next
  assert.equal((await f.store.waitForPersistence()).selectedProxy, 'Manual')
  assert.equal(f.manager.getCurrentProfile().selectedProxy, 'Manual')
})

for (const fresh of ['Node-B', 'Node-C']) {
  test('newer explicit offline setting survives cancellation: ' + fresh, async () => {
    const { initSettingsStore } = loadService('services/SettingsStore.ts', {
      electron: { app: { getPath: () => 'synthetic' } },
      './JsonFileStorageAdapter': { JsonFileStorageAdapter: class {
        async get() { return { selectedProxy: 'Node-A' } }
        async set() {}
      } },
    })
    const store = await initSettingsStore()
    const f = await runtimeFixture('Node-A', store)
    f.service.selectionWriteVersion = () => store.selectionWriteVersion
    const gate = Promise.withResolvers()
    const entered = Promise.withResolvers()
    f.service.setSettings = async patch => {
      const write = store.patch(patch)
      entered.resolve()
      await gate.promise
      await write
    }
    const pending = f.service.setSelectedProxy('Node-B')
    await entered.promise
    await f.service.disconnect()
    await store.patch({ selectedProxy: fresh })
    gate.resolve()
    assert.equal(await pending, 'superseded')
    assert.equal((await store.waitForPersistence()).selectedProxy, fresh)
    f.service.runPreflight = async () => {}
    await f.service.connect()
    assert.equal(f.manager.getCurrentProfile().selectedProxy, fresh)
  })
}
