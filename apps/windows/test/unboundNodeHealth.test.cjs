const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const { EventEmitter } = require('node:events')

function load(relative, imports, globals) {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/services', relative), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  }}).outputText
  const exports = {}
  new Function('exports', 'require', ...Object.keys(globals), js)(exports, name => {
    if (Object.hasOwn(imports, name)) return imports[name]
    if (['crypto','@slave-vpn/core','@slave-vpn/shared','@slave-vpn/runtime','@slave-vpn/config'].includes(name)) return require(name)
    throw Error('Unexpected import: ' + name)
  }, ...Object.values(globals))
  return exports
}

function fixture(t) {
  let now = 100000
  let current = 'A'
  let state = 'idle'
  const logs = [], events = []
  const logger = { getLogger: () => ({ info() {}, warn() {}, error: (_, msg) => logs.push(msg) }) }
  const channels = { IpcChannel: { EVENT_RUNTIME_EVENT: 'event', EVENT_VPN_STATUS: 'status' } }
  const window = { sendToRenderer: (key, value) => { if (key === 'event') events.push(value) } }
  const globals = {
    Date: class extends Date { static now() { return now } },
    crypto: require('node:crypto'),
    fetch: async () => ({ok:true, json:async () => ({now:await current})}),
  }
  const {NodeHealthManager} = load('NodeHealthManager.ts', {
    '../logger':logger, '../window':window, '../../shared/ipc/channels':channels,
  }, globals)
  const health = new NodeHealthManager()
  t.after(() => health.dispose())
  const {RuntimeServiceImpl} = load('impl/RuntimeServiceImpl.ts', {
    electron:{}, '../../logger':logger, '../../window':window, '../../../shared/ipc/channels':channels,
    '../NodeHealthManager':{getNodeHealthManager:()=>health},
    './ConfigSourceService':{getConfigSourceService:()=>({getServerList:async()=>[]})},
    './sources/WindowsSystemProxy':{enableSystemProxy(){},disableSystemProxy(){}},
    './RuntimeEnvironmentValidator':{}, '../DnsProfileService':{}, '../RoutingScenarioService':{},
    '../SubscriptionStore':{}, '../SubscriptionAggregatorService':{},
  }, globals)
  const manager = Object.assign(new EventEmitter(), {
    getState:()=>state, getHealth:()=>({checkedAt:0,connectivityOk:true,apiResponding:false}),
    getCurrentProfileHash:()=>null, isConnectionDesired:()=>true,
  })
  const runtime = new RuntimeServiceImpl({ manager, apiSecret:'fixture', getSettings:()=>({notificationsEnabled:false}) })
  return { runtime,health,events,logs,manager,
    change(next, proxy) {
      current = proxy
      state = next
      manager.emit('stateChanged',{state})
    },
    error(after) {
      now += after
      manager.emit('logLine',{level:'error',message:'dial i/o timeout'})
    },
  }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

for (const name of ['A','SLAVE-AUTO']) {
  test('unbound log keeps global diagnostics and leaves ' + name + ' healthy', async t => {
    const f = fixture(t)
    f.change('running',name)
    await tick()
    assert.equal(f.runtime.getStatus().activeProxy,name)
    for (const delay of [0,9999,2,10001]) f.error(delay)
    assert.equal(f.logs.length,4)
    assert.equal(f.events.filter(e=>e.kind==='proxy.timeout' && !e.metadata?.node && e.severity==='warning').length,3)
    assert.deepEqual(f.health.getHealthSummary(),{total:0,quarantined:0,degraded:0})
    f.change('idle')
    f.change('running','B')
    await tick()
    f.error(1)
    assert.equal(f.runtime.getStatus().activeProxy,'B')
    assert.equal(f.events.filter(e=>e.kind==='proxy.timeout').length,4)
    assert.equal(f.health.getHealthSummary().total,0)
  })
}

test('reconnect before discovery preserves explicit A quarantine and connectivity count',async t=>{
  const f=fixture(t)
  f.change('running','A')
  await tick()
  assert.equal(f.runtime.getStatus().activeProxy,'A')
  for(let i=0;i<3;i++) f.health.recordFailure('A','proxy.timeout')
  assert.equal(f.health.isQuarantined('A'),true)
  f.change('reconnecting')
  const pending=Promise.withResolvers()
  f.change('running',pending.promise)
  await tick()
  assert.equal(f.runtime.getStatus().activeProxy,'A')
  assert.equal(f.health.isQuarantined('A'),true)
  pending.resolve('B')
  await tick()
  assert.equal(f.runtime.getStatus().activeProxy,'B')
  assert.equal((await f.runtime.getConnectivity()).quarantinedNodes,1)
  assert.deepEqual(f.health.getQuarantinedNodes(),['A'])
  f.health.recordSuccess('A')
  assert.equal(f.health.isQuarantined('A'),false)
  assert.equal((await f.runtime.getConnectivity()).quarantinedNodes,undefined)
})

test('disabled TUN produces no tunnel warning or adapter suggestion', async t => {
  const f = fixture(t)
  const health = { processAlive: true, apiResponding: true, connectivityOk: true,
    dnsOk: true, trafficActive: false, tunAvailable: null, checkedAt: 1 }
  f.manager.getHealth = () => health
  f.manager.emit('healthChanged', { health })
  assert.equal(f.events.some(e => e.kind === 'health.tunnel_unstable'), false)
  assert.equal((await f.runtime.getConnectivity()).suggestion, undefined)
  health.tunAvailable = false
  f.manager.emit('healthChanged', { health })
  assert.ok(f.events.some(e => e.kind === 'health.tunnel_unstable'))
  assert.match((await f.runtime.getConnectivity()).suggestion, /TUN/)
})
