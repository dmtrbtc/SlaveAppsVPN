const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const ts = require('typescript')
const tick = () => new Promise(resolve => setImmediate(resolve))
const later = () => Promise.withResolvers()
const files = new Map()
function load(file, imports = {}, globals = {}) {
  if (!files.has(file)) {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/main', file + '.ts'), 'utf8')
    files.set(file, ts.transpileModule(source, { compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS
    }}).outputText)
  }
  const exports = {}
  new Function('exports', 'require', ...Object.keys(globals), files.get(file))(exports, name => {
    assert.ok(Object.hasOwn(imports, name), name)
    return imports[name]
  }, ...Object.values(globals))
  return exports
}
const channels = load('../shared/ipc/channels')
const logger = { getLogger: () => ({ info(){}, warn(){}, debug(){} }) }
function fixture(fetch, AbortSignal = globalThis.AbortSignal) {
  const calls = [], events = [], timers = new Set(), alarms = new Map()
  let now = 0, probe = async () => 10
  const clock = {
    performance: { now: () => now },
    setInterval(fn) { timers.add(fn); return fn },
    clearInterval(fn) { timers.delete(fn) },
    setTimeout(fn, delay) { alarms.set(fn, now + delay); return fn },
    clearTimeout(fn) { alarms.delete(fn) }
  }
  const { NodeBalancer } = load('../../../../packages/runtime/src/balancer/NodeBalancer', {}, clock)
  const { NodeBalancerService } = load('services/NodeBalancerService', {
    '@slave-vpn/runtime': { NodeBalancer: fetch ? NodeBalancer : class extends NodeBalancer {
      constructor() { super({ probe(name, url, ms, signal) {
        calls.push({ name, signal })
        return probe(name, signal)
      } }, null) }
    }},
    '../../shared/ipc/channels': channels, '../logger': logger,
    '../window': { sendToRenderer: (_, state) => events.push(state) }
  }, { ...clock, fetch, AbortSignal })
  const svc = new NodeBalancerService(0, '')
  return { svc, calls, events, timers, alarms, setProbe(fn) { probe = fn },
    advance(ms, run = true) {
      now += ms
      if (!run) return
      const scheduled = [...alarms]
      for (const [fn, time] of scheduled) if (time <= now) { alarms.delete(fn); fn() }
    },
    round() {
      const scheduled = [...timers]
      for (const fn of scheduled) fn()
    },
    names: () => svc.getState().nodes.map(n => n.name) }
}

test('01/02/03/09 periodic reads cache only and explicit refresh distinguishes empty, dirty and failure', async () => {
  const f = fixture()
  let data = ['A'], reads = 0
  f.svc.setProxyNamesProvider(async () => { reads++; return data }, () => data)
  await f.svc.setEnabled(true)
  await tick()
  assert.deepEqual(f.names(), ['A'])
  for (const names of [['B'], ['B','C','C'], ['C','B'], ['C'], ['D']]) {
    data = names
    f.round()
    await tick()
    assert.deepEqual(f.names(), [...new Set(names)])
  }
  assert.equal(reads, 1)
  data = []
  await f.svc.setEnabled(false)
  await f.svc.setEnabled(true)
  assert.equal(f.svc.getMembership().desired, 'empty')
  for (data of [null, ['A', 1], ['']]) {
    f.round()
    assert.equal(f.svc.getMembership().desired, 'unknown')
    assert.deepEqual(f.names(), [])
  }
  f.svc.setProxyNamesProvider(async () => { throw Error('fixture') })
  await f.svc.setEnabled(true)
  assert.equal(f.svc.getState().currentBest, null)
  assert.equal(f.svc.getMembership().desired, 'unknown')
})

test('04/05/07/10 old timer, same name and old delayed success cannot publish across configure', async () => {
  const f = fixture(), old = later()
  f.svc.configure(['A'])
  f.setProbe(() => old.promise)
  await f.svc.setEnabled(true)
  const [retired] = f.timers
  f.setProbe(async () => 90)
  f.svc.configure(['A'])
  await tick()
  old.resolve(1)
  retired()
  await tick()
  assert.deepEqual(f.svc.getState().nodes.map(n => [n.name, n.latencyMs, n.probeCount]), [['A',90,1]])
  f.svc.configure(['B'])
  await tick()
  f.round()
  await tick()
  assert.deepEqual(f.names(), ['B'])
  assert.deepEqual(f.calls.map(x => x.name), ['A','A','B','B'])
  f.svc.stop()
  const count = f.events.length
  retired()
  assert.equal(f.events.length,count)
})

for (const reject of [true,false]) test('06/11 latest explicit consumer owns refresh, old reject=' + reject, async () => {
  const f = fixture(), a = later(), b = later(), writes = []
  let count = 0
  f.svc.setProxyNamesProvider(() => ++count === 1 ? a.promise : b.promise)
  const enabling = f.svc.setEnabled(true, { patch: async p => writes.push(p) })
  const pending = Array.from({length:100}, () => f.svc.probeAll())
  await Promise.all(pending.slice(0,-1))
  assert.equal(count,1)
  assert.equal((await enabling).isCurrent(),true)
  assert.deepEqual(writes,[{balancerEnabled:true}])
  if (reject) a.reject(Error('old'))
  else a.resolve(['A'])
  await tick()
  assert.equal(count,2)
  b.resolve(['B'])
  await pending.at(-1)
  assert.deepEqual(f.names(), ['B'])
  assert.deepEqual(f.calls.map(x => x.name), ['B'])
})

test('12 provider slot held through timeout and queued expiration before drain', async () => {
  const f = fixture(), stuck = later()
  let count = 0
  f.svc.setProxyNamesProvider(() => ++count === 1 ? stuck.promise : Promise.resolve(['B']))
  for (let i=0;i<100;i++) {
    const pending = f.svc.setEnabled(true)
    assert.equal(f.alarms.size,1)
    f.advance(15000)
    await pending
    f.round()
    assert.equal(f.timers.size,1)
  }
  assert.equal(count,1)
  const queued = f.svc.probeAll()
  f.advance(15000,false)
  stuck.resolve(['A'])
  await queued
  assert.equal(count,1)
  assert.equal(f.svc.getMembership().desired,'unknown')
  await f.svc.probeAll()
  assert.deepEqual(f.names(),['B'])
})

test('12 active provider completion exactly at deadline loses before timer runs', async () => {
  const f = fixture(), slow = later()
  f.svc.setProxyNamesProvider(() => slow.promise)
  const wait = f.svc.setEnabled(true)
  f.advance(15000,false)
  slow.resolve(['A'])
  await wait
  assert.equal(f.calls.length,0)
  assert.equal(f.alarms.size,0)
})

test('08/13/14 ignored abort retains capacity across 100 restarts and timer ticks', async () => {
  const f = fixture(), stuck = later()
  f.setProbe(() => stuck.promise)
  f.svc.configure(['A'])
  await f.svc.setEnabled(true)
  for (let i=0;i<100;i++) { f.round(); await tick() }
  assert.equal(f.calls.length,1)
  for (let i=0;i<100;i++) {
    const [old] = f.timers
    await f.svc.setEnabled(false)
    f.svc.configure([String(i)])
    await f.svc.setEnabled(true)
    old()
    f.round()
    assert.equal(f.timers.size,1)
    assert.ok(f.alarms.size<=1)
  }
  assert.equal(f.calls.length,8)
  f.svc.stop()
  assert.ok(f.calls.every(c => c.signal.aborted))
  const before = f.events.length
  stuck.resolve(1)
  await tick()
  assert.equal(f.events.length,before)
  await f.svc.setEnabled(true)
  await tick()
  for (let i=0;i<8;i++) { f.round(); await tick() }
  assert.equal(f.svc.getState().nodes[0].probeCount,5)
})

test('13 ApiProber combines local deadline and cancellation, late body discarded', async () => {
  const body = later(), signals = []
  const f = fixture(async (_, { signal }) => {
    signals.push(signal)
    return { ok:true, json: () => body.promise }
  })
  f.svc.configure(['A'])
  await f.svc.setEnabled(true)
  await tick()
  assert.equal(signals[0].aborted,false)
  f.svc.stop()
  assert.equal(signals[0].aborted,true)
  body.resolve({delay:1})
  await tick()
  assert.deepEqual(f.names(),[])
})

// Extract the production composition function without loading Electron or starting bootstrap.
const bootstrap = fs.readFileSync(path.resolve(__dirname, '../src/main/bootstrap.ts'), 'utf8')
const bindText = bootstrap.slice(bootstrap.indexOf('function bindMembership('),bootstrap.indexOf('// Wires tray menu'))
function setup(runtime, mixed = false) {
  const f = fixture()
  let removed = false, fail = false, names = ['A'], enabled = true
  const getSecureStorage = () => ({ delete() { if (fail) throw Error('failed'); removed=true }, clearTokens(){} })
  const config = load('services/impl/ConfigSourceService',{
    '../../security/SecureStorage':{getSecureStorage},'../SettingsStore':{},'../../logger':logger,
    './sources/SubscriptionUrlSource':{},'./sources/SingleProxySource':{},'./sources/RemnawaveKeySource':{},
    './sources/subscriptionNormalizer':{},'./sources/subscriptionHeaders':{},'@slave-vpn/core':{},'@slave-vpn/config':{}
  })
  const source = config.getConfigSourceService()
  source.getMeta = () => null
  source.getCanonicalSourceIdentity = () => null
  source.validate = async () => ({valid:true})
  const entry = { id:'1', name:'fixture', enabled:true, autoUpdateMinutes:15 }
  const store = { list: () => mixed && enabled ? [entry] : [], getById: () => entry,
    add:()=>({created:true,entry}),remove(){},reorder:()=>[entry],update:()=>entry,getInput:()=>null }
  const storeModule = { getSubscriptionStore: () => store }
  const {SubscriptionAggregatorService} = load('services/SubscriptionAggregatorService',{
    '@slave-vpn/config':{buildClashYaml:()=>names.join(',')},'./SubscriptionStore':storeModule,'./SettingsStore':{},
    './impl/ConfigSourceService':config,'./impl/sources/SubscriptionUrlSource':{},'./impl/sources/SingleProxySource':{},
    './impl/sources/RemnawaveKeySource':{},'../logger':logger,crypto:require('node:crypto'),
    '@slave-vpn/core':{aggregateProxies:()=>({proxies:names,warnings:[],perSubscription:{}})}
  })
  const aggregate = new SubscriptionAggregatorService()
  aggregate.fetchOne = async () => ({ proxies:[],error:null })
  const getSubscriptionAggregator = () => aggregate
  const bind = new Function('getSubscriptionAggregator','getConfigSourceService','getProxyNamesFromYaml',
    ts.transpile(bindText,{target:ts.ScriptTarget.ES2022})+'\nreturn bindMembership')
  const release = bind(getSubscriptionAggregator,config.getConfigSourceService,y=>y ? y.split(',') : [])(runtime,f.svc)
  const handlers = {}, services = {has:key=>key==='runtime',resolve:()=>runtime}
  const registry = {services, handleIpc:(k,_,fn)=>{handlers[k]=fn}}
  const window = { sendToRenderer(){} }
  const {SubscriptionScheduler} = load('services/SubscriptionScheduler',{
    './SubscriptionStore':storeModule,'./SubscriptionAggregatorService':{getSubscriptionAggregator},
    '../logger':logger,'../window':window,'../../shared/ipc/channels':channels,'../ipc/registry':registry
  },{setTimeout:()=>({unref(){}}),clearTimeout(){}})
  const scheduler = new SubscriptionScheduler()
  const common = {
    '../../../shared/ipc/channels':channels,'../../../shared/ipc/schemas':{},
    '../../../shared/ipc/types':load('../shared/ipc/types'),'../registry':registry,
    '../../services/impl/ConfigSourceService':config,'../../security/SecureStorage':{getSecureStorage},
    '../../bootstrap':{updateRuntimeConfigSource(){aggregate.invalidateConfigSource()}},
    '../../services/SubscriptionAggregatorService':{getSubscriptionAggregator},
    '../../services/SubscriptionScheduler':{getSubscriptionScheduler:()=>scheduler},
    '../../services/SubscriptionStore':storeModule,'../../services/impl/sources/SingleProxySource':{},
    '@slave-vpn/config':{isProxyUri:()=>false,normalizeProxyUriInput:v=>v},'../../logger':logger,
    '../../window':window,zod:require('zod'),electron:{}
  }
  load('ipc/handlers/config-source.handler',common).registerConfigSourceHandlers()
  load('ipc/handlers/auth.handler',common).registerAuthHandlers()
  load('ipc/handlers/subscriptions.handler',common).registerSubscriptionsHandlers()
  return {...f,source,release,aggregate,scheduler,removed:()=>removed,fail:()=>{fail=true},
    invoke:(key,arg={})=>handlers[channels.IpcChannel[key]](arg),
    build(next){ names=next; return aggregate.buildSnapshot([]) },
    replace(next){names=next}}
}

for (const event of ['CONFIG_SOURCE_CLEAR','AUTH_LOGOUT']) {
  for (const mixed of [false,true]) test('15 '+event+' mixed='+mixed,async () => {
    const {service} = await require('./manualRuntime.cjs')('Node-A')
    await service.disconnect()
    const f = setup(service,mixed)
    const source = {}
    service.setConfigSource(source)
    const snapshot = f.build(['A'])
    service.profileListener(snapshot.hash)
    await f.svc.setEnabled(true)
    await tick()
    assert.deepEqual(f.names(),['A'])
    const pending = later()
    f.source.computeServerList = () => pending.promise
    const list = f.source.getServerList()
    assert.equal((await f.invoke(event)).ok,true)
    assert.equal(f.removed(),true)
    assert.equal(service.configSource,undefined)
    assert.equal(f.aggregate.getLastSnapshot(),null)
    assert.deepEqual(f.names(),[])
    pending.resolve([{name:'A'}])
    assert.deepEqual(await list,[])
    f.replace(['B'])
    if (mixed) assert.equal((await f.aggregate.getSnapshotOrFetch()).yaml,'B')
    else await assert.rejects(f.aggregate.getSnapshotOrFetch(),/No enabled/)
    f.round()
    assert.deepEqual(f.names(),[])
    f.release()
    assert.equal(f.timers.size,0)
  })
}

test('15 failed clear keeps cache, successful clear preserves unrelated provider and cleanup detaches',async () => {
  const {service}=await require('./manualRuntime.cjs')('Node-A')
  const provider={}
  service.configSource=provider
  const f=setup(service)
  const snap=f.build(['A'])
  f.fail()
  await assert.rejects(f.invoke('CONFIG_SOURCE_CLEAR'),/failed/)
  assert.equal(f.aggregate.getLastSnapshot(),snap)
  f.release()
  assert.equal(f.source.clearListeners.size,0)
  const g=setup(service)
  await g.invoke('CONFIG_SOURCE_CLEAR')
  assert.equal(service.configSource,provider)
  g.release()
})

test('15 running manager accepts A, rejects B, periodic cache never recommends rejected B',async () => {
  const {service,manager,engine}=await require('./manualRuntime.cjs')('Node-A')
  const f=setup(service,true)
  service.fetchSubscriptionYaml=async () => {
    const s=f.aggregate.getLastSnapshot()
    return {yaml:s.yaml,proxyCount:1,source:'aggregator',snapshotHash:s.hash}
  }
  f.build(['Node-A'])
  await f.svc.setEnabled(true)
  assert.equal(f.calls.length,0)
  await service.notifySubscriptionsChanged()
  await tick()
  assert.equal(manager.getCurrentProfile().subscriptionYaml,'Node-A')
  assert.deepEqual(f.names(),['Node-A'])
  assert.equal(f.svc.getMembership().native,'unknown')
  f.aggregate.invalidateSnapshot()
  f.build(['Node-B'])
  engine.updateProfile=async()=>{throw Error('rejected')}
  await service.notifySubscriptionsChanged()
  f.round()
  await tick()
  assert.equal(manager.getCurrentProfile().subscriptionYaml,'Node-A')
  assert.equal(f.svc.getMembership().profile,'unknown')
  assert.deepEqual(f.names(),[])
  f.release()
})

test('15 disconnected subscription actions and scheduled refresh withdraw current recommendation',async () => {
  const {service}=await require('./manualRuntime.cjs')('Node-A')
  await service.disconnect()
  const f=setup(service,true)
  await f.svc.setEnabled(true)
  for(const key of ['ADD','REMOVE','REORDER','UPDATE','REFRESH','REFRESH_ALL','SCHEDULED']){
    const snap=f.build(['A'])
    service.profileListener(snap.hash)
    await tick()
    assert.deepEqual(f.names(),['A'])
    if (key==='SCHEDULED'){
      f.scheduler.start()
      await f.scheduler.runJob('1')
      f.scheduler.stop()
    } else {
      const result=await f.invoke('SUBSCRIPTIONS_'+key,{id:'1',ids:['1'],enabled:false,type:'single-proxy',input:'fake'})
      assert.equal(result.ok,true,key)
    }
    assert.deepEqual(f.names(),[],key)
  }
  f.release()
})

test('13 timeout reaches fetch and discarded late response cannot publish a latency', async () => {
  const timeout = new AbortController()
  const deferred = later()
  let signal
  const f = fixture(async (_, opts) => {
    signal = opts.signal
    return {ok:true,json:()=>deferred.promise}
  }, {
    timeout(ms) { assert.equal(ms,6000); return timeout.signal },
    any(signals) { return AbortSignal.any(signals) }
  })
  f.svc.configure(['A'])
  await f.svc.setEnabled(true)
  await tick()
  timeout.abort()
  assert.equal(signal.aborted,true)
  deferred.resolve({delay:1})
  await tick()
  assert.equal(f.svc.getState().currentBest,null)
  assert.equal(f.svc.getState().nodes[0].latencyMs,null)
})

test('10/15 invalidate during manager update forbids an old same-name confirmation', async () => {
  const {service,engine}=await require('./manualRuntime.cjs')('Node-A')
  const f=setup(service,true)
  service.fetchSubscriptionYaml=async () => {
    const s=f.aggregate.getLastSnapshot()
    return {yaml:s.yaml,proxyCount:1,source:'aggregator',snapshotHash:s.hash}
  }
  f.build(['Node-A'])
  const started=later(), resume=later()
  engine.updateProfile=async()=>{started.resolve(); await resume.promise; return 'hot'}
  await f.svc.setEnabled(true)
  const pending=service.notifySubscriptionsChanged()
  await started.promise
  f.aggregate.invalidateSnapshot()
  f.build(['Node-A'])
  resume.resolve()
  await pending
  f.round()
  await tick()
  assert.equal(f.calls.length,0)
  assert.equal(f.svc.getMembership().profile,'unknown')
  await service.notifySubscriptionsChanged()
  await tick()
  assert.deepEqual(f.names(),['Node-A'])
  f.release()
})

test('11 multiple invalidations discard a live provider without cancelling user enable', async () => {
  const f=fixture(), delayed=later(), writes=[]
  f.svc.setProxyNamesProvider(()=>delayed.promise,()=>null)
  const enable=f.svc.setEnabled(true,{patch:async p=>writes.push(p)})
  f.svc.invalidateMembership()
  f.svc.invalidateMembership()
  const op=await enable
  assert.equal(op.isCurrent(),true)
  assert.deepEqual(writes,[{balancerEnabled:true}])
  const prior=f.events.length
  delayed.resolve(['A'])
  await tick()
  assert.equal(f.calls.length,0)
  assert.equal(f.events.length,prior)
  assert.equal(f.svc.getMembership().desired,'unknown')
})

test('09 manual measurement while disabled retains metrics only',async()=>{
  const f=fixture()
  f.svc.setProxyNamesProvider(async()=>['A'])
  await f.svc.setEnabled(false)
  await f.svc.probeAll()
  assert.deepEqual(f.names(),['A'])
  assert.equal(f.svc.getState().currentBest,null)
  assert.equal(f.timers.size,0)
})

test('Sol: changed clean snapshot during ordinary connect must confirm the new current profile',async () => {
  const {service,manager}=await require('./manualRuntime.cjs')('Node-A')
  await service.disconnect()
  const f=setup(service,true)
  f.build(['Node-A'])
  await f.svc.setEnabled(true)
  service.runPreflight=async()=>{}
  service.fetchSubscriptionYaml=async function(fresh){
    assert.equal(fresh,true)
    f.replace(['Node-B'])
    const s=await f.aggregate.getSnapshotOrFetch(fresh)
    return {yaml:s.yaml,proxyCount:1,source:'aggregator',snapshotHash:s.hash}
  }
  await service.connect()
  assert.equal(manager.getState(),'running')
  assert.equal(manager.getCurrentProfile().subscriptionYaml,'Node-B')
  await tick()
  for(let i=0;i<3;i++){f.round();await tick()}
  const state=f.svc.getMembership()
  assert.equal(state.native,'unknown')
  console.log(JSON.stringify({profile:manager.getCurrentProfile().subscriptionYaml,
    desired:f.aggregate.getLastSnapshot()?.yaml, membership:state, calls:f.calls.map(x=>x.name)}))
  f.release()
  assert.equal(state.profile,'matched')
  assert.ok(f.calls.some(call=>call.name==='Node-B'))
})

test('Sol: stuck probe cap holds across disjoint large memberships',async()=>{
  const f=fixture(), d=later()
  f.setProbe(()=>d.promise)
  for(let turn=0;turn<100;turn++){
    const retired=[...f.timers]
    f.svc.configure(Array.from({length:20},(_,i)=>turn+'-'+i))
    if(turn===0) await f.svc.setEnabled(true)
    for(const cb of retired) cb()
    f.round()
    f.advance(15001)
    await tick()
  }
  assert.equal(f.calls.length,8)
  assert.ok(f.calls.every(p=>p.signal.aborted))
  assert.equal(f.alarms.size,0)
  assert.equal(f.timers.size,1)
  const before=f.events.length
  d.resolve(9)
  await tick()
  assert.equal(f.events.length,before)
  f.setProbe(async()=>4)
  f.round()
  await tick()
  assert.equal(f.calls.length,28)
  assert.ok(f.names().every(n=>n.startsWith('99-')))
  f.svc.stop()
})

test('Sol: running AUTH_LOGOUT withdraws prior state and old body after disconnect',async()=>{
  const {service,manager}=await require('./manualRuntime.cjs')('Node-A')
  const f=setup(service,true), old=later()
  const snap=f.build(['Node-A'])
  service.profileListener(snap.hash)
  f.setProbe(()=>old.promise)
  await f.svc.setEnabled(true)
  assert.equal(f.calls.length,1)
  service.getStatus=()=>({state:manager.getState()==='running'?'connected':'disconnected'})
  assert.equal((await f.invoke('AUTH_LOGOUT')).ok,true)
  assert.equal(manager.getState(),'idle')
  assert.equal(f.aggregate.getLastSnapshot(),null)
  assert.equal(f.calls[0].signal.aborted,true)
  const before=f.events.length
  old.resolve(1)
  await tick()
  assert.deepEqual(f.names(),[])
  assert.equal(f.events.length,before)
  f.release()
})

// Keep manualRuntime's platform mocks, swapping only its aggregate dependency.
// Restore the real fetch method so the resolved snapshot crosses both awaits.
async function resolvedFixture(connect) {
  const script = fs.readFileSync(require.resolve('./manualRuntime.cjs'), 'utf8')
  const seam = 'mod.require = name => {'
  assert.equal(script.split(seam).length, 2)
  let f
  const holder = {}
  new Function('module','require','__dirname','getAggregate',
    script.replace(seam, seam + " if (name === '../SubscriptionAggregatorService') return { getSubscriptionAggregator: getAggregate }")
  )(holder,require,__dirname,()=>f.aggregate)
  const runtime = await holder.exports('Node-A')
  const {service} = runtime
  if (connect) await service.disconnect()
  delete service.fetchSubscriptionYaml
  service.runPreflight = async () => {}
  f = setup(service,true)
  f.build(['Node-A'])
  if (!connect) f.aggregate.invalidateSnapshot()
  f.replace(['Node-B'])
  await f.svc.setEnabled(true)
  // Explicit enable can populate a dirty cache. Force reload to resolve again.
  if (!connect) f.aggregate.invalidateSnapshot()
  return {...runtime,f}
}

for (const connect of [true,false]) {
  const action = connect ? 'connect' : 'reload'
  for (const phase of ['current','returned','settings','manager','published']) {
    test('R3 ' + action + ': same-name revision transition at ' + phase, async () => {
      const {service,manager,f} = await resolvedFixture(connect)
      const invalidate = () => {
        f.aggregate.invalidateSnapshot()
        f.build(['Node-B'])
      }
      const fetch = service.fetchSubscriptionYaml.bind(service)
      let resolved = false
      service.fetchSubscriptionYaml = async fresh => {
        const value = await fetch(fresh)
        assert.equal(value.yaml,'Node-B')
        resolved = true
        if (phase === 'returned') invalidate()
        return value
      }
      const wait = service.waitForSettings
      service.waitForSettings = async () => {
        const settings = await wait()
        if (phase === 'settings' && resolved) invalidate()
        return settings
      }
      const op = connect ? 'connect' : 'updateProfile'
      const original = manager[op].bind(manager)
      let calls = 0
      manager[op] = async profile => {
        calls++
        const result = await original(profile)
        if (phase === 'manager') invalidate()
        return result
      }
      const pending = connect ? service.connect() : service.notifySubscriptionsChanged()
      const before = phase === 'returned' || phase === 'settings'
      if (before && connect) await assert.rejects(pending,/Subscription (snapshot superseded|source changed)/)
      else await pending
      await tick()
      assert.equal(resolved,true)
      assert.equal(calls,before ? 0 : 1)
      if (!before) assert.equal(manager.getCurrentProfile().subscriptionYaml,'Node-B')
      if (phase === 'published') {
        assert.equal(f.svc.getMembership().profile,'matched')
        invalidate()
      }
      f.round()
      await tick()
      assert.equal(f.svc.getMembership().profile,phase === 'current' ? 'matched' : 'unknown')
      assert.deepEqual(f.names(),phase === 'current' ? ['Node-B'] : [])
      if (before || phase === 'manager') assert.equal(f.calls.length,0)
      assert.equal(f.svc.getMembership().native,'unknown')
      f.release()
    })
  }
}
