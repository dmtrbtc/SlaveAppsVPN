const {test}=require('node:test')
const assert=require('node:assert/strict')
const {EventEmitter}=require('node:events')
const {SingboxProcessManager}=require('../dist/singbox/SingboxProcessManager')
const {SingboxEngine}=require('../dist/engine/SingboxEngine')
const {EngineEventBus}=require('../dist/engine/EngineEvents')
const flush=async()=>{await Promise.resolve();await Promise.resolve();await Promise.resolve()}
const fake=()=>{const m=new SingboxProcessManager(new EngineEventBus());const p=new EventEmitter();const signals=[];p.pid=123;p.kill=s=>{signals.push(s);return true};m.process=p;return {m,p,signals}}
test('singbox termination only completes after confirmed forced exit',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake();let done=false
 const pending=m.kill().then(()=>{done=true})
 t.mock.timers.tick(5000);await flush();const prematurely=done
 p.emit('exit',0);await pending
 assert.deepEqual(signals,['SIGTERM','SIGKILL'])
 assert.equal(prematurely,false);assert.equal(m.getPid(),null)
 assert.equal(p.listenerCount('exit'),0)
})
test('singbox missing exit rejects and retains handle for retry',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 const outcome=m.kill().then(()=>({ok:true}),e=>({ok:false,message:String(e)}))
 t.mock.timers.tick(5000);await flush();t.mock.timers.tick(5000);await flush()
 const result=await outcome
 assert.equal(result.ok,false);assert.match(result.message,/exit|termination/i)
 assert.equal(m.process,p);assert.equal(m.getPid(),123)
 const next=m.kill();p.emit('exit',0);await next
 assert.equal(m.getPid(),null);assert.deepEqual(signals,['SIGTERM','SIGKILL','SIGTERM'])
})
test('singbox concurrent cleanup shares one termination result',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 const a=m.kill(),b=m.kill();p.emit('exit',0);await Promise.all([a,b])
 assert.deepEqual(signals,['SIGTERM']);assert.equal(m.getPid(),null)
})
test('singbox start cannot overwrite config while prior process termination unconfirmed',async()=>{
 const e=new SingboxEngine();e.initConfig={workingDir:'synthetic'};e.api={};let write=0,spawn=0
 e.processManager.getPid=()=>123;e.processManager.kill=async()=>{throw Error('termination unconfirmed')}
 e.writeConfig=async()=>{write++};e.processManager.spawn=async()=>{spawn++;throw Error('prior process alive')}
 await assert.rejects(e.start({generatorSettings:{tunEnabled:false}}))
 assert.equal(write,0);assert.equal(spawn,0)
})
test('singbox dispose does not report idle if process termination unconfirmed',async()=>{
 const e=new SingboxEngine();e.fsm.transition('starting');e.fsm.transition('running')
 e.processManager.getPid=()=>123;e.processManager.kill=async()=>{throw Error('termination unconfirmed')}
 await assert.rejects(e.dispose(),/termination unconfirmed/)
 assert.notEqual(e.getState(),'idle')
})
test('singbox normal exit confirmation resolves without escalation',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake();const pending=m.kill()
 p.emit('exit',0);await pending;t.mock.timers.tick(10000)
 assert.deepEqual(signals,['SIGTERM']);assert.equal(m.getPid(),null)
})

test('singbox signal failure removes pending escalation and retains process',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const {m,p,signals}=fake()
 p.kill=s=>{signals.push(s);throw Error('synthetic signal failure')}
 await assert.rejects(m.kill(),/synthetic signal failure/)
 assert.equal(m.getPid(),123)
 assert.equal(p.listenerCount('exit'),0)
 t.mock.timers.tick(10000)
 assert.deepEqual(signals,['SIGTERM'])
})

function selectionFixture(read) {
  const engine = new SingboxEngine()
  const states = []
  let kills = 0
  let signal
  engine.initConfig = { workingDir: 'synthetic', binaryPath: 'synthetic' }
  engine.writeConfig = async () => {}
  engine.processManager.spawn = async () => {}
  engine.processManager.kill = async () => { kills++ }
  engine.healthMonitor = { configure() {}, start() {}, stop() {} }
  engine.trafficMonitor = { start() {}, stop() {} }
  engine.on('stateChanged', event => states.push(event.state))
  engine.api = {
    isAlive: async () => true,
    getVersion: async () => ({ version: 'fixture' }),
    selectProxy: async (group, target, requestSignal) => {
      signal = requestSignal
      throw Error('private PUT body')
    },
    getProxyGroup: async (group, requestSignal) => {
      assert.equal(group, 'SLAVE-SELECT')
      assert.equal(requestSignal, signal)
      return read(requestSignal)
    },
  }
  const start = () => engine.start({ selectedProxy: 'A', generatorSettings: { tunEnabled: false } })
  return { engine, start, states, kills: () => kills }
}

test('singbox rejected PUT needs current selection and exact membership', async () => {
  const f = selectionFixture(() => ({ all: ['B', 'A'], now: 'A' }))
  await f.start()
  assert.equal(f.engine.getState(), 'running')
  assert.equal(f.kills(), 0)
  await f.engine.stop()
})

test('singbox rejects ambiguous readback without exposing API data', async () => {
  for (const response of [
    null, undefined, {}, { now: 'A' }, { all: ['A'] }, { all: 'A', now: 'A' },
    { all: ['A', null], now: 'A' }, { all: ['A'], now: ['A'] },
    { all: ['B'], now: 'A' }, { all: ['A', 'B'], now: 'B' },
    () => { throw Error('private GET body') },
  ]) {
    const f = selectionFixture(typeof response === 'function' ? response : () => response)
    await assert.rejects(f.start(), { message: 'Sing-box initial proxy selection unconfirmed' })
    assert.equal(f.engine.getState(), 'error')
    assert.equal(f.kills(), 1)
    assert.ok(!f.states.includes('running'))
  }
})

for (const action of ['timeout', 'stop', 'replace']) {
  test('singbox pending selection readback fenced by ' + action, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const f = selectionFixture(signal => {
      entered.resolve(signal)
      return pending.promise
    })
    const outcome = f.start().catch(error => error)
    const signal = await entered.promise
    if (action === 'timeout') t.mock.timers.tick(20_000)
    else if (action === 'stop') await f.engine.stop()
    else f.engine.cancelStartup('replace')
    const error = await outcome
    assert.match(error.message, action === 'timeout' ? /timeout/ : /cancelled/)
    assert.equal(signal.aborted, true)
    assert.equal(f.kills(), 1)
    assert.ok(!f.states.includes('running'))
    f.engine.api.selectProxy = async () => {}
    await f.start()
    pending.resolve({ all: ['A'], now: 'A' })
    await flush()
    assert.equal(f.engine.getState(), 'running')
    assert.equal(f.states.filter(state => state === 'running').length, 1)
    assert.equal(f.kills(), 1)
    await f.engine.stop()
  })
}

const hotProfile = selectedProxy => ({ selectedProxy, generatorSettings: { tunEnabled: false } })

async function hotFixture(read) {
  const f = selectionFixture(read)
  f.engine.api.selectProxy = async () => {}
  await f.start()
  f.engine.api.selectProxy = async () => { throw Error('private controller response') }
  f.engine.api.getProxyGroup = async (group, signal, strict) => {
    assert.equal(group, 'SLAVE-SELECT')
    assert.equal(strict, true)
    return read(signal)
  }
  return f
}

test('hot lost reply accepts only the confirmed requested member', async () => {
  const f = await hotFixture(() => ({ all: ['A', 'B'], now: 'B' }))
  assert.equal(await f.engine.updateProfile(hotProfile('B')), 'hot')
  assert.equal(f.engine.currentProfile.selectedProxy, 'B')
  assert.equal(f.kills(), 0)
  await f.engine.stop()
})

test('hot unknown blocks even identical selection until a fresh start', async () => {
  for (const body of [undefined, { all: ['A', 'B'], now: 'A' }, { all: ['A'], now: 'B' },
    { all: ['C'], now: 'C' }, { all: ['B', null], now: 'B' }]) {
    const f = await hotFixture(() => body)
    await assert.rejects(f.engine.updateProfile(hotProfile('B')), /^Error: Selection unconfirmed$/)
    let writes = 0
    f.engine.api.selectProxy = async () => { writes++ }
    for (const target of ['A', 'B']) await assert.rejects(f.engine.updateProfile(hotProfile(target)))
    assert.equal(writes, 0)
    assert.equal(f.kills(), 0)
    assert.equal(f.engine.getState(), 'running')
    await f.engine.stop()
    await f.start()
    assert.equal(await f.engine.updateProfile(hotProfile('B')), 'hot')
    assert.equal(writes, 2)
    await f.engine.stop()
  }
})

for (const reason of ['timeout', 'replace', 'stop']) {
  test('hot readback cannot publish after ' + reason, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const f = await hotFixture(signal => { entered.resolve(signal); return pending.promise })
    const outcome = f.engine.updateProfile(hotProfile('B')).catch(error => error)
    const signal = await Promise.race([entered.promise, outcome.then(() => null)])
    assert.ok(signal)
    if (reason === 'timeout') t.mock.timers.tick(5000)
    else if (reason === 'stop') await f.engine.stop()
    else f.engine.cancelStartup('replace')
    assert.equal((await outcome).message, 'Selection unconfirmed')
    assert.equal(signal.aborted, true)
    pending.resolve({ all: ['B'], now: 'B' })
    await flush()
    assert.equal(f.engine.currentProfile.selectedProxy, 'A')
    assert.equal(f.kills(), reason === 'stop' ? 1 : 0)
    if (reason !== 'stop') await f.engine.stop()
  })
}

test('late application after GET A blocks same-hash skip and second PUT until reconnect', async () => {
  const { RuntimeManager } = require('../dist/RuntimeManager')
  const f = selectionFixture(() => {})
  const manager = new RuntimeManager(() => f.engine)
  f.engine.initialize = async () => {}
  await manager.initialize('singbox', {})
  let current = 'A'
  const writes = []
  f.engine.api.selectProxy = async (_, target) => {
    writes.push(target)
    if (target === 'B') throw Error('reply lost')
    current = target
  }
  f.engine.api.getProxyGroup = async () => ({ all: ['A', 'B'], now: current })
  await manager.connect(hotProfile('A'))
  await assert.rejects(manager.updateProfile(hotProfile('B')), /Selection unconfirmed/)
  current = 'B'
  assert.equal(manager.isSelectionUnconfirmed(), true)
  assert.equal(manager.getCurrentProfile().selectedProxy, 'A')
  await assert.rejects(manager.updateProfile(hotProfile('A')), /Selection unconfirmed/)
  assert.equal(current, 'B')
  assert.deepEqual(writes, ['A', 'B'])
  await manager.disconnect()
  await manager.connect(hotProfile('A'))
  assert.equal(manager.isSelectionUnconfirmed(), false)
  assert.equal(current, 'A')
  await manager.disconnect()
})
