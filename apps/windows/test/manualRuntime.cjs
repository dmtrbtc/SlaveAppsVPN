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
function runtimeFixture(desired, persistedStore, channels = {}, emit = () => {}) {
  const { RuntimeManager } = require('@slave-vpn/runtime')
  const settings = { selectedProxy: desired, vpnMode: 'blocked', notificationsEnabled: false }
  let dashboardYaml = 'proxies: []'
  let legacyEntries = []
  let legacyReads = 0
  const { RuntimeServiceImpl } = loadService('services/impl/RuntimeServiceImpl.ts', {
    electron: { Notification: {} }, '../../../shared/ipc/channels': { IpcChannel: channels },
    '../../window': { sendToRenderer: emit }, './RuntimeEnvironmentValidator': {},
    '../NodeHealthManager': { getNodeHealthManager: () => ({ getQuarantinedNodes: () => [] }) },
    './ConfigSourceService': { getConfigSourceService: () => ({ getServerList: async () => { legacyReads++; return legacyEntries } }) },
    '../../logger': { getLogger: () => logger },
    '../DnsProfileService': { buildEngineDnsProfile: () => ({ fakeIp: { enabled: false } }), resolveDohUrl: () => 'https://example.test/dns-query' },
    '../RoutingScenarioService': { getRoutingScenarioService: () => ({ composePolicyForMode: () => null }) },
    '../SubscriptionStore': { getSubscriptionStore: () => ({ list: () => [{ enabled: true }] }) },
    '../SubscriptionAggregatorService': { getSubscriptionAggregator: () => ({
      getSnapshotOrFetch: async () => ({ yaml: dashboardYaml, totalProxies: 1, warnings: [], revision: 1, hash: 'synthetic' }),
    }) },
    './sources/WindowsSystemProxy': {},
  })
  const applied = []
  let state = 'idle'
  const engine = { initialize: async () => {}, on: () => () => {}, getState: () => state,
    getHealth: () => ({ checkedAt: 0 }),
    start: async p => { state = 'running'; applied.push(p) },
    stop: async () => { state = 'idle' },
    updateProfile: async p => { applied.push(p); return 'hot' } }
  const manager = new RuntimeManager(() => engine)
  return (async () => {
    await manager.initialize('mihomo', {})
    const service = new RuntimeServiceImpl({ manager, getSettings: () => persistedStore ? persistedStore.getAll() : settings,
      setSettings: persistedStore ? async patch => { await persistedStore.patch(patch) } : patch => Object.assign(settings, patch),
      waitForSettings: persistedStore ? () => persistedStore.waitForPersistence() : undefined })
    service.fetchSubscriptionYaml = async () => ({ yaml: dashboardYaml, proxyCount: 1, source: 'aggregator' })
    const initial = service.buildDesiredProfile('proxies: []', persistedStore ? persistedStore.getAll() : settings)
    await manager.connect(initial)
    return { service, manager, applied, settings, engine,
      setDashboardYaml: value => { dashboardYaml = value },
      setLegacyEntries: value => { legacyEntries = value },
      legacyReads: () => legacyReads }
  })()
}
module.exports = runtimeFixture
