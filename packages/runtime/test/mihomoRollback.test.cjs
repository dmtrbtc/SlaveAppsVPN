const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { MihomoEngine } = require('../dist/mihomo/MihomoEngine')

const profile = () => ({ subscriptionYaml: 'proxies: []', selectedProxy: 'Manual', vpnMode: 'blocked',
  generatorSettings: { tunEnabled: true, tunStack: 'mixed', mixedPort: 7890,
    fallbackDns: [], dnsOverHttps: 'https://example.test/dns-query', fakeIpEnabled: true } })

test('lifecycle diagnostics expose fixed errors without arbitrary secrets or API bodies', () => {
  const { safeLifecycleError } = require('../dist/state/safeLifecycleError')
  assert.equal(safeLifecycleError(new Error('Cannot start engine in state: stopping')).errorMessage,
    'Cannot start engine in state: stopping')
  for (const message of ['token=synthetic-secret', 'Mihomo API error 400: synthetic-secret']) {
    assert.ok(!JSON.stringify(safeLifecycleError(new Error(message))).includes('synthetic-secret'))
  }
})

async function integratedFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mihomo-integrated-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const engine = new MihomoEngine()
  await engine.initialize({ workingDir: dir, apiPort: 19090, apiSecret: 'synthetic', binaryPath: 'synthetic' })
  let alive = false; let exit; let spawns = 0; let failSelection = false; let failKill = false
  engine.processManager.spawn = async cb => { assert.equal(alive, false); alive = true; exit = cb; spawns++ }
  engine.processManager.getPid = () => alive ? 123 : null
  engine.processManager.kill = async reason => {
    if (failKill) throw new Error('termination unconfirmed')
    if (alive) { alive = false; exit(reason, 0) }
  }
  engine.api = { isAlive: async () => alive, getVersion: async () => ({ version: 'synthetic' }),
    getProxyGroup: async () => ({ all: ['SLAVE-AUTO', 'Manual'] }),
    selectProxy: async () => { if (failSelection) { failSelection = false; throw new Error('selection failed') } } }
  engine.healthMonitor = { configure() {}, start() {}, stop() {} }
  engine.trafficMonitor = { start() {}, stop() {} }
  return { engine, dir, spawns: () => spawns,
    crash: () => { alive = false; exit('crashed', 1) },
    failSelection: () => { failSelection = true }, failKill: () => { failKill = true } }
}
test('RuntimeManager reconnects real Mihomo start path from crashed state', async t => {
  const f = await integratedFixture(t)
  const { RuntimeManager } = require('../dist/RuntimeManager')
  // The engine was initialized by the fixture; only this setup step is replaced.
  f.engine.initialize = async () => {}
  const manager = new RuntimeManager(() => f.engine, { autoReconnect: false })
  await manager.initialize('mihomo', {})
  await manager.connect(profile()); f.crash()
  assert.equal(manager.getState(), 'crashed')
  await manager.connect(profile())
  assert.equal(manager.getState(), 'running'); assert.equal(f.spawns(), 2)
  await manager.disconnect(); assert.equal(manager.getState(), 'idle')
})
test('initial selection failure leaves real start path in error without running event', async t => {
  const f = await integratedFixture(t); const states = []
  f.engine.on('stateChanged', ({ state }) => states.push(state))
  f.failSelection(); await assert.rejects(f.engine.start(profile()), /selection failed/)
  assert.equal(f.engine.getState(), 'error'); assert.ok(!states.includes('running'))
  assert.equal(f.engine.processManager.getPid(), null)
})

test('removed saved proxy does not turn a healthy startup into a recovery loop', async t => {
  const f = await integratedFixture(t)
  const selected = []; const warnings = []
  f.engine.api.getProxyGroup = async () => ({ all: ['SLAVE-AUTO', 'Manual'] })
  f.engine.api.selectProxy = async (_, name) => {
    selected.push(name)
    if (name === 'removed-node') throw new Error('Mihomo API error 400: proxy not exist')
  }
  f.engine.on('logLine', event => warnings.push(event))
  await f.engine.start({ ...profile(), selectedProxy: 'removed-node' })
  assert.equal(f.engine.getState(), 'running')
  assert.equal(f.engine.currentProfile.selectedProxy, 'SLAVE-AUTO')
  assert.equal(f.spawns(), 1)
  assert.equal(selected.at(-1), 'SLAVE-AUTO')
  assert.ok(warnings.some(event => event.message.includes('saved_proxy_unavailable')))
  await f.engine.stop()
})

test('RuntimeManager records AUTO as last-good after removed saved proxy fallback', async t => {
  const f = await integratedFixture(t)
  f.engine.initialize = async () => {}
  f.engine.api.getProxyGroup = async () => ({ all: ['SLAVE-AUTO', 'Manual'] })
  f.engine.api.selectProxy = async (_, name) => {
    if (name === 'removed-node') throw new Error('Mihomo API error 400: proxy not exist')
  }
  const { RuntimeManager } = require('../dist/RuntimeManager')
  const manager = new RuntimeManager(() => f.engine, { autoReconnect: false })
  await manager.initialize('mihomo', {})
  await manager.connect({ ...profile(), selectedProxy: 'removed-node' })
  assert.equal(manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
  await manager.disconnect()
})

test('available saved proxy selection failure remains fatal', async t => {
  const f = await integratedFixture(t)
  f.engine.api.getProxyGroup = async () => ({ all: ['SLAVE-AUTO', 'Manual'] })
  f.engine.api.selectProxy = async () => { throw new Error('selection transport failed') }
  await assert.rejects(f.engine.start(profile()), /selection transport failed/)
  assert.equal(f.engine.getState(), 'error')
  assert.equal(f.engine.processManager.getPid(), null)
})

test('stop timeout leaves a failed state which recovery can retry', async t => {
  const f = await integratedFixture(t)
  await f.engine.start(profile()); f.failKill()
  await assert.rejects(f.engine.stop(), /termination unconfirmed/)
  assert.equal(f.engine.getState(), 'error')
  assert.equal(f.spawns(), 1)
})

test('explicit profile restart cannot silently replace an invalid target with AUTO', async t => {
  const f = await integratedFixture(t)
  await f.engine.start(profile())
  f.engine.api.selectProxy = async (_, name) => {
    if (name === 'removed-node') throw new Error('selection failed')
  }
  const next = { ...profile(), selectedProxy: 'removed-node',
    generatorSettings: { ...profile().generatorSettings, mixedPort: 7891 } }
  await assert.rejects(f.engine.updateProfile(next), /selection failed/)
  assert.equal(f.engine.getState(), 'running')
  assert.deepEqual(f.engine.currentProfile, profile())
  await f.engine.stop()
})
test('process exit after forced kill resolves and removes termination listener', async t => {
  const { ProcessManager } = require('../dist/mihomo/ProcessManager')
  const { EngineEventBus } = require('../dist/engine/EngineEvents')
  const { EventEmitter } = require('node:events')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new ProcessManager(new EngineEventBus()); const proc = new EventEmitter()
  proc.kill = () => true; manager.process = proc
  const pending = manager.kill(); t.mock.timers.tick(5000)
  proc.emit('exit', 0); await pending
  assert.equal(manager.getPid(), null); assert.equal(proc.listenerCount('exit'), 0)
  t.mock.timers.tick(5000)
})
test('post-spawn process error does not masquerade as confirmed exit', () => {
  const { ProcessWatcher } = require('../dist/mihomo/ProcessWatcher')
  const { EventEmitter } = require('node:events')
  const watcher = new ProcessWatcher(); const proc = new EventEmitter(); const exits = []
  proc.pid = 123
  watcher.attach(proc, (...args) => exits.push(args))
  proc.emit('error', new Error('synthetic kill failure'))
  assert.equal(exits.length, 0)
  proc.emit('exit', 1, null); assert.equal(exits.length, 1)
})
test('real start and restart restore previous profile after initial candidate selection fails', async t => {
  const f = await integratedFixture(t)
  await f.engine.start(profile()); f.failSelection()
  const next = { ...profile(), generatorSettings: { ...profile().generatorSettings, mixedPort: 7891 } }
  await assert.rejects(f.engine.updateProfile(next), /selection failed/)
  assert.equal(f.engine.getState(), 'running')
  assert.deepEqual(f.engine.currentProfile, profile())
  assert.equal(f.spawns(), 3)
  assert.match(await fs.readFile(path.join(f.dir, 'config.yaml'), 'utf8'), /mixed-port: 7890/)
})
test('unconfirmed termination blocks later start before config mutation', async t => {
  const f = await integratedFixture(t)
  await f.engine.start(profile()); f.failKill()
  const next = { ...profile(), generatorSettings: { ...profile().generatorSettings, mixedPort: 7891 } }
  await assert.rejects(f.engine.updateProfile(next))
  const before = await fs.readFile(path.join(f.dir, 'config.yaml'), 'utf8')
  await assert.rejects(f.engine.start(next))
  assert.equal(await fs.readFile(path.join(f.dir, 'config.yaml'), 'utf8'), before)
  assert.equal(f.spawns(), 1)
  assert.equal(f.engine.getState(), 'error')
})
test('process kill waits for exit after escalation and rejects missing exit', async t => {
  const { ProcessManager } = require('../dist/mihomo/ProcessManager')
  const { EngineEventBus } = require('../dist/engine/EngineEvents')
  const { EventEmitter } = require('node:events')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new ProcessManager(new EngineEventBus())
  const proc = new EventEmitter(); const signals = []
  proc.kill = signal => { signals.push(signal); return true }
  manager.process = proc
  let settled = false
  const pending = manager.kill().finally(() => { settled = true })
  const rejected = assert.rejects(pending, /exit|termination/i)
  t.mock.timers.tick(5000); await Promise.resolve(); await Promise.resolve()
  assert.equal(settled, false)
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
  t.mock.timers.tick(5000); await rejected
  assert.equal(manager.process, proc)
})

async function fixture(t, failures = []) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mihomo-rollback-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const config = path.join(dir, 'config.yaml')
  await fs.writeFile(config, 'last-good')
  const engine = new MihomoEngine()
  const calls = []; const counts = {}
  const step = async name => {
    calls.push(name)
    const count = counts[name] = (counts[name] || 0) + 1
    if (failures.includes(`${name}:${count}`)) throw new Error(`failed ${name}`)
  }
  engine.initConfig = { workingDir: dir }
  engine.currentProfile = profile()
  engine.fsm.transition('starting'); engine.fsm.transition('running')
  engine.api = {
    reloadConfig: () => step('put'), closeAllConnections: () => step('close'),
    selectProxy: async (_, name) => { await step('select'); calls.push(name) },
  }
  engine.processManager.kill = async () => step('kill')
  engine.writeConfig = async () => {
    await fs.writeFile(config, 'candidate')
    await step('write')
  }
  const completed = []
  engine.on('reloadCompleted', event => completed.push(event))
  return { engine, calls, completed, config, next: { ...profile(), vpnMode: 'full' } }
}

for (const failure of ['write:1', 'put:1', 'close:1', 'select:1']) {
  test(`${failure} restores disk, applied config and manual target`, async t => {
    const f = await fixture(t, [failure])
    await assert.rejects(f.engine.updateProfile(f.next), /failed/)
    assert.equal(await fs.readFile(f.config, 'utf8'), 'last-good')
    assert.equal(f.engine.getState(), 'running')
    assert.deepEqual(f.engine.currentProfile, profile())
    assert.deepEqual(f.calls.slice(-4), ['put', 'select', 'Manual', 'close'])
    assert.equal(f.completed.length, 0)
    assert.equal(await f.engine.updateProfile(f.next), 'reconnect')
  })
}
for (const failure of ['put:2', 'select:1']) {
  test(`rollback ${failure} stops engine and reports error`, async t => {
    const f = await fixture(t, ['put:1', failure])
    await assert.rejects(f.engine.updateProfile(f.next), /rollback failed/)
    assert.equal(f.engine.getState(), 'error')
    assert.ok(f.calls.includes('kill'))
    assert.equal(f.completed.length, 0)
    await assert.rejects(f.engine.updateProfile(f.next), /state: error/)
  })
}
test('unreadable recovery artifact prevents any mutation', async t => {
  const f = await fixture(t)
  await fs.unlink(f.config)
  await assert.rejects(f.engine.updateProfile(f.next))
  assert.deepEqual(f.calls, [])
  assert.equal(f.engine.getState(), 'running')
})
test('ambiguous hot selection failure restores previous selection', async t => {
  const f = await fixture(t, ['select:1'])
  await assert.rejects(f.engine.updateProfile({ ...profile(), selectedProxy: 'Other' }))
  assert.deepEqual(f.calls, ['select', 'select', 'Manual', 'close'])
  assert.equal(f.engine.getState(), 'running')
})
test('successful hot selection activates target before closing old sessions', async t => {
  const f = await fixture(t)
  assert.equal(await f.engine.updateProfile({ ...profile(), selectedProxy: 'Other' }), 'hot')
  assert.deepEqual(f.calls, ['select', 'Other', 'close'])
  assert.equal(f.engine.currentProfile.selectedProxy, 'Other')
})
for (const recoveryFails of [false, true]) {
  test(`full restart failure, recovery fails=${recoveryFails}`, async t => {
    const f = await fixture(t)
    f.engine.restart = async () => { throw new Error('start failed') }
    f.engine.start = async p => {
      f.engine.fsm.transition('starting')
      if (recoveryFails) { f.engine.fsm.transition('error'); throw new Error('recovery start failed') }
      f.engine.fsm.transition('running')
      f.engine.currentProfile = p
    }
    const next = { ...profile(), generatorSettings: { ...profile().generatorSettings, mixedPort: 7891 } }
    await assert.rejects(f.engine.updateProfile(next))
    assert.equal(f.engine.getState(), recoveryFails ? 'error' : 'running')
    assert.deepEqual(f.engine.currentProfile, profile())
    assert.equal(f.completed.length, 0)
  })
}

test('rollback disk write failure reports error and stops the engine', async t => {
  const f = await fixture(t, ['put:1'])
  const write = fs.writeFile
  t.mock.method(fs, 'writeFile', async (file, data, ...args) => {
    if (file === f.config && data === 'last-good') throw new Error('disk unavailable')
    return write(file, data, ...args)
  })
  await assert.rejects(f.engine.updateProfile(f.next), /rollback failed/)
  assert.equal(f.engine.getState(), 'error')
  assert.equal(f.completed.length, 0)
})

async function startupFixture(t, Engine) {
  const { RuntimeManager } = require('../dist/RuntimeManager')
  const engine = new Engine()
  const manager = new RuntimeManager(() => engine)
  let now = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const exits = []
  const states = []
  let kills = 0
  const probe = Promise.withResolvers()
  await manager.initialize(engine.engineType, { workingDir: 'fixture', binaryPath: 'fixture', apiPort: 1, apiSecret: '' })
  engine.on('stateChanged', ({ state }) => states.push(state))
  engine.writeConfig = async () => {}
  engine.startFinalMaskSidecars = async () => {}
  engine.processManager.spawn = async exit => { exits.push(exit) }
  engine.processManager.kill = async () => { kills++ }
  engine.healthMonitor = { configure() {}, start() {}, stop() {} }
  engine.trafficMonitor = { start() {}, stop() {} }
  engine.api.isAlive = () => probe.promise
  engine.api.getVersion = async () => ({ version: 'fixture' })
  engine.api.selectProxy = async () => {}
  const flush = () => new Promise(setImmediate)
  const advance = async ms => {
    now += ms
    t.mock.timers.tick(ms)
    await flush()
  }
  return { manager, engine, probe, exits, states, kills: () => kills, advance, flush,
    elapse(ms) { now += ms } }
}

for (const [kind, Engine, budget] of [
  ['mihomo', MihomoEngine, 15000],
  ['singbox', require('../dist/engine/SingboxEngine').SingboxEngine, 20000],
]) {
  for (const phase of ['isAlive', 'getVersion', 'selectProxy']) {
    test('startup ' + kind + ' bounds hanging ' + phase + ' and isolates a fresh connect', async t => {
      const f = await startupFixture(t, Engine)
      f.engine.api.isAlive = async () => true
      const original = f.engine.api[phase]
      f.engine.api[phase] = () => f.probe.promise
      let failure
      const pending = f.manager.connect(profile()).catch(error => { failure = error })
      await f.flush()
      await f.advance(budget - 1)
      assert.equal(failure, undefined)
      await f.advance(1)
      assert.match(failure?.message ?? 'pending', /within timeout/)
      await pending
      assert.equal(f.kills(), 1)
      assert.equal(f.manager.getState(), 'error')
      assert.equal(f.manager.getCurrentProfile(), null)
      f.engine.api[phase] = original
      await f.manager.connect(profile())
      f.probe.resolve(true)
      f.exits[0]('crashed', 1)
      await f.advance(30000)
      assert.equal(f.manager.getState(), 'running')
      assert.equal(f.kills(), 1)
      assert.equal(f.exits.length, 2)
      assert.equal(f.states.filter(s => s === 'running').length, 1)
    })
  }

  test('startup ' + kind + ' rejects late success before delayed timer dispatch', async t => {
    const f = await startupFixture(t, Engine)
    const pending = f.manager.connect(profile())
    await f.flush()
    f.elapse(budget + 1)
    f.probe.resolve(true)
    await assert.rejects(pending, /within timeout/)
    assert.equal(f.states.includes('running'), false)
  })

  test('startup ' + kind + ' retries unavailable API and accepts timely success', async t => {
    const f = await startupFixture(t, Engine)
    let calls = 0
    f.engine.api.isAlive = async () => ++calls > 1
    const pending = f.manager.connect(profile())
    await f.flush()
    await f.advance(500)
    await pending
    assert.equal(calls, 2)
    assert.equal(f.manager.getState(), 'running')
    await f.advance(budget)
    assert.equal(f.kills(), 0)
  })

  for (const action of ['crash', 'stop', 'disconnect', 'dispose']) {
    test('startup ' + kind + ' cancels on ' + action + ' before late API response', async t => {
      const f = await startupFixture(t, Engine)
      let rejected = false
      const pending = f.manager.connect(profile()).catch(() => { rejected = true })
      await f.flush()
      const ending = action === 'crash' ? f.exits[0]('crashed', 1)
        : action === 'stop' ? f.engine.stop() : f.manager[action]()
      await f.flush()
      assert.equal(rejected, true)
      await Promise.all([pending, ending])
      f.probe.resolve(true)
      await f.advance(30000)
      assert.equal(f.states.includes('running'), false)
      assert.equal(f.manager.getState(), action === 'crash' ? 'error' : 'idle')
      assert.equal(f.exits.length, 1)
      assert.equal(f.kills(), 1)
    })
  }
}

for (const [kind, Engine] of [
  ['mihomo', MihomoEngine],
  ['singbox', require('../dist/engine/SingboxEngine').SingboxEngine],
]) {
  test('startup ' + kind + ' superseded request cannot stop the replacement', async t => {
    const f = await startupFixture(t, Engine)
    let signal
    f.engine.api.isAlive = async s => {
      if (signal) return true
      signal = s
      return f.probe.promise
    }
    const first = assert.rejects(f.manager.connect(profile()), /cancelled/)
    await f.flush()
    const next = f.manager.connect({ ...profile(), selectedProxy: 'B' })
    await f.flush()
    assert.equal(signal?.aborted, true)
    await Promise.all([first, next])
    f.probe.reject(new Error('late rejection'))
    await f.advance(30000)
    assert.equal(f.manager.getCurrentProfile().selectedProxy, 'B')
    assert.deepEqual(f.states.filter(s => s === 'running'), ['running'])
    assert.equal(f.kills(), 1)
    assert.equal(f.exits.length, 2)
  })

  test('startup ' + kind + ' disconnect during config restart prevents rollback launch', async t => {
    const f = await startupFixture(t, Engine)
    f.engine.api.isAlive = async () => true
    await f.manager.connect(profile())
    f.engine.api.isAlive = () => f.probe.promise
    const changed = profile()
    changed.generatorSettings.tunEnabled = false
    const pending = assert.rejects(f.manager.updateProfile(changed), /cancelled/)
    await f.flush()
    const ending = f.manager.disconnect()
    await f.flush()
    assert.equal(f.manager.getState(), 'idle')
    await Promise.all([pending, ending])
    f.probe.resolve(true)
    await f.advance(30000)
    assert.equal(f.manager.getCurrentProfile(), null)
    assert.equal(f.exits.length, 2)
    assert.equal(f.kills(), 2)
    assert.deepEqual(f.states.filter(s => s === 'running'), ['running'])
  })
}

for (const Engine of [MihomoEngine, require('../dist/engine/SingboxEngine').SingboxEngine]) {
  test('startup ' + Engine.name + ' disconnect during pre-restart stop prevents the next spawn', async t => {
    const f = await startupFixture(t, Engine)
    f.engine.api.isAlive = async () => true
    await f.manager.connect(profile())
    const gate = Promise.withResolvers()
    f.engine.processManager.kill = () => gate.promise
    const next = profile()
    next.generatorSettings.tunEnabled = false
    const updating = f.manager.updateProfile(next).catch(error => error.message)
    await f.flush()
    const ending = f.manager.disconnect()
    gate.resolve()
    await ending
    assert.equal(f.exits.length, 1)
    assert.equal(await updating, 'Engine startup cancelled')
    assert.equal(f.manager.getState(), 'idle')
  })
}

for (const action of ['stop', 'dispose', 'both', 'partial', 'unconfirmed']) {
  test('FinalMask shutdown joins pending acquisition: ' + action, async t => {
    const f = await startupFixture(t, MihomoEngine)
    const e = f.engine
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    const stopped = []
    const child = name => ({ async stop() {
      stopped.push(name)
      if (action === 'unconfirmed' && stopped.length === 1) throw new Error('termination unconfirmed')
    } })
    e.startFinalMaskSidecars = async () => {
      if (action === 'partial') e.finalMaskSidecars.push(child('first'))
      entered.resolve()
      await release.promise
      e.finalMaskSidecars.push(child('late'))
      e.finalMaskProxies.set('late', {})
      if (action === 'partial') throw new Error('partial spawn')
    }
    const start = assert.rejects(f.manager.connect(profile()), /cancelled|partial spawn/)
    await entered.promise
    let returned = false
    const shutdown = (action === 'both' ? Promise.all([e.stop(), e.dispose()]) :
      action === 'dispose' ? e.dispose() : e.stop()).finally(() => { returned = true })
    const checked = action === 'unconfirmed' ? assert.rejects(shutdown, /termination unconfirmed/) : shutdown
    await f.flush()
    const premature = returned
    release.resolve()
    await Promise.all([start, checked])
    assert.equal(premature, false)
    assert.equal(f.exits.length, 0)
    assert.equal(f.states.includes('running'), false)
    assert.deepEqual(stopped, action === 'partial' ? ['first', 'late'] : ['late'])
    if (action === 'unconfirmed') {
      assert.equal(e.getState(), 'error')
      assert.equal(e.finalMaskSidecars.length, 1)
      await e.stop()
      assert.deepEqual(stopped, ['late', 'late'])
    }
    assert.equal(e.getState(), 'idle')
    assert.equal(e.finalMaskSidecars.length, 0)
    assert.equal(e.finalMaskProxies.size, 0)
    if (action !== 'stop') return
    e.startFinalMaskSidecars = async () => { e.finalMaskSidecars.push(child('next')) }
    f.probe.resolve(true)
    await f.manager.connect(profile())
    await f.flush()
    assert.equal(e.getState(), 'running')
    assert.deepEqual(stopped, ['late'])
    await f.manager.disconnect()
    assert.deepEqual(stopped, ['late', 'next'])
  })
}
