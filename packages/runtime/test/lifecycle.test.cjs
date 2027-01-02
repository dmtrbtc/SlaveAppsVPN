const { test } = require('node:test')
const assert = require('node:assert/strict')
const { RuntimeManager } = require('../dist/RuntimeManager')

const profile = (selectedProxy = 'SLAVE-AUTO') => ({
  subscriptionYaml: 'proxies: []', selectedProxy, vpnMode: 'blocked',
  generatorSettings: { tunEnabled: true, tunStack: 'mixed', mixedPort: 7890,
    fakeIpEnabled: true, dnsOverHttps: 'https://example.test/dns-query', fallbackDns: [] },
})
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
async function setup() {
  const calls = []
  const engine = {
    getState: () => 'running',
    initialize: async () => {}, on: () => () => {},
    start: async p => { calls.push(['start', p]) },
    updateProfile: async p => { calls.push(['update', p]); return 'reconnect' },
    stop: async () => { calls.push(['stop']) },
    dispose: async () => {},
  }
  const manager = new RuntimeManager(() => engine)
  await manager.initialize('mihomo', {})
  await manager.connect(profile())
  return { manager, engine, calls }
}
test('clean connect and duplicate notifications cause one start and zero reloads', async () => {
  const { manager, calls } = await setup()
  const results = await Promise.all(Array.from({ length: 5 }, () => manager.updateProfile(profile())))
  assert.deepEqual(results, ['none', 'none', 'none', 'none', 'none'])
  assert.deepEqual(calls.map(c => c[0]), ['start'])
})
test('concurrent different updates are serialized and latest state wins', async () => {
  const { manager, engine } = await setup()
  const gate = deferred(); const entered = deferred()
  let active = 0; let maximum = 0; const selected = []
  engine.updateProfile = async p => {
    maximum = Math.max(maximum, ++active)
    selected.push(p.selectedProxy)
    if (selected.length === 1) { entered.resolve(); await gate.promise }
    active--; return 'hot'
  }
  const a = manager.updateProfile(profile('A'))
  await entered.promise
  const b = manager.updateProfile(profile('B'))
  gate.resolve(); await Promise.all([a, b])
  assert.equal(maximum, 1)
  assert.deepEqual(selected, ['A', 'B'])
  assert.equal(manager.getCurrentProfile().selectedProxy, 'B')
})
test('failed reload retains last good profile and does not poison queue', async () => {
  const { manager, engine } = await setup()
  engine.updateProfile = async () => { throw new Error('reload failed') }
  await assert.rejects(manager.updateProfile(profile('A')), /reload failed/)
  assert.equal(manager.getCurrentProfile().selectedProxy, 'SLAVE-AUTO')
  engine.updateProfile = async () => 'hot'
  await manager.updateProfile(profile('B'))
  assert.equal(manager.getCurrentProfile().selectedProxy, 'B')
})
test('disconnect waits for active reload and cancels queued stale updates', async () => {
  const { manager, engine, calls } = await setup()
  const gate = deferred(); const entered = deferred()
  engine.updateProfile = async p => {
    calls.push(['update', p]); entered.resolve(); await gate.promise; return 'hot'
  }
  const a = manager.updateProfile(profile('A'))
  await entered.promise
  const b = manager.updateProfile(profile('B'))
  const stop = manager.disconnect()
  assert.equal(calls.some(c => c[0] === 'stop'), false)
  gate.resolve(); await Promise.all([a, b, stop])
  assert.deepEqual(calls.map(c => c[0]), ['start', 'update', 'stop'])
  assert.equal(manager.getCurrentProfile(), null)
})
test('queued profile is immutable and getters cannot mutate applied state', async () => {
  const { manager } = await setup()
  const next = profile('A')
  const operation = manager.updateProfile(next)
  next.selectedProxy = 'B'
  await operation
  const snapshot = manager.getCurrentProfile(); snapshot.selectedProxy = 'C'
  assert.equal(manager.getCurrentProfile().selectedProxy, 'A')
})
test('real routing mode change is applied', async () => {
  const { manager, calls } = await setup()
  await manager.updateProfile({ ...profile(), vpnMode: 'full' })
  assert.equal(calls.length, 2)
  assert.equal(manager.getCurrentProfile().vpnMode, 'full')
})
test('YAML comments, mapping order and flow formatting do not trigger reload', async () => {
  const { manager, calls } = await setup()
  await manager.updateProfile({ ...profile(), subscriptionYaml: '# provider timestamp\r\nproxies: [ ]\r\n' })
  assert.equal(calls.length, 1)
})

for (const reconnectManually of [false, true]) test(`default crash retry respects connection revision, manual reconnect=${reconnectManually}`, async t => {
  const { EventEmitter } = require('node:events'); const events = new EventEmitter()
  let restarts = 0; let state = 'idle'
  const engine = { initialize: async () => {}, getState: () => state,
    on: (name, fn) => { events.on(name, fn); return () => events.off(name, fn) },
    start: async () => { state = 'running' }, stop: async () => { state = 'idle' },
    restart: async () => { restarts++; state = 'running' } }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new RuntimeManager(() => engine)
  await manager.initialize('mihomo', {}); await manager.connect(profile())
  state = 'crashed'; events.emit('stopped', { reason: 'crashed' })
  if (reconnectManually) { await manager.disconnect(); await manager.connect(profile('New')) }
  t.mock.timers.tick(1000)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  assert.equal(restarts, reconnectManually ? 0 : 1)
  await manager.disconnect()
})

// A completed async engine operation is not publication authority after its
// manager lifecycle has been superseded. Pause the successor to observe the
// exact stale-completion window before it has a chance to clear/replace state.
for (const successor of ['disconnect', 'dispose', 'connect']) {
  test(`in-flight start cannot publish a retired profile before ${successor} finishes`, async () => {
    const firstEntered = deferred(), firstRelease = deferred()
    const secondEntered = deferred(), secondRelease = deferred()
    const engine = {
      getState: () => 'running', initialize: async () => {}, on: () => () => {},
      start: async p => {
        if (p.selectedProxy === 'Old') { firstEntered.resolve(); await firstRelease.promise }
        else { secondEntered.resolve(); await secondRelease.promise }
      },
      stop: async () => { secondEntered.resolve(); await secondRelease.promise },
      dispose: async () => { secondEntered.resolve(); await secondRelease.promise },
    }
    const manager = new RuntimeManager(() => engine)
    await manager.initialize('mihomo', {})
    const original = manager.connect(profile('Old'))
    await firstEntered.promise
    const superseding = successor === 'disconnect' ? manager.disconnect() : successor === 'dispose' ? manager.dispose() : manager.connect(profile('New'))
    firstRelease.resolve(); await original; await secondEntered.promise
    try {
      assert.deepEqual({ profile: manager.getCurrentProfile(), hash: manager.getCurrentProfileHash(), desired: manager.isConnectionDesired() },
        { profile: null, hash: null, desired: successor === 'connect' })
    } finally { secondRelease.resolve(); await superseding }
    if (successor === 'connect') {
      assert.equal(manager.getCurrentProfile().selectedProxy, 'New')
      assert.equal(typeof manager.getCurrentProfileHash(), 'string')
    } else {
      assert.equal(manager.getCurrentProfile(), null)
      assert.equal(manager.getCurrentProfileHash(), null)
    }
  })
  test(`in-flight update cannot replace last-known-good state before ${successor} finishes`, async () => {
    const { manager, engine } = await setup()
    const initialHash = manager.getCurrentProfileHash()
    const firstEntered = deferred(), firstRelease = deferred()
    const secondEntered = deferred(), secondRelease = deferred()
    engine.updateProfile = async () => { firstEntered.resolve(); await firstRelease.promise; return 'hot' }
    engine.stop = async () => { secondEntered.resolve(); await secondRelease.promise }
    engine.dispose = async () => { secondEntered.resolve(); await secondRelease.promise }
    engine.start = async () => { secondEntered.resolve(); await secondRelease.promise }
    const original = manager.updateProfile(profile('Retired'))
    await firstEntered.promise
    const superseding = successor === 'disconnect' ? manager.disconnect() : successor === 'dispose' ? manager.dispose() : manager.connect(profile('New'))
    firstRelease.resolve(); const result = await original; await secondEntered.promise
    try {
      // 'none' is the existing stale queued-operation sentinel, not a native ACK.
      assert.deepEqual({ result, selected: manager.getCurrentProfile().selectedProxy, hash: manager.getCurrentProfileHash(), desired: manager.isConnectionDesired() },
        { result: 'none', selected: 'SLAVE-AUTO', hash: initialHash, desired: successor === 'connect' })
    } finally { secondRelease.resolve(); await superseding }
    if (successor === 'connect') {
      assert.equal(manager.getCurrentProfile().selectedProxy, 'New')
      assert.notEqual(manager.getCurrentProfileHash(), initialHash)
    } else {
      assert.equal(manager.getCurrentProfile(), null)
      assert.equal(manager.getCurrentProfileHash(), null)
    }
  })
}

test('current start and current update still publish owned applied metadata and normal reload result', async () => {
  const engine = {
    getState: () => 'running', initialize: async () => {}, on: () => () => {},
    start: async p => { p.selectedProxy = 'EngineFallback' },
    updateProfile: async () => 'hot', stop: async () => {}, dispose: async () => {},
  }
  const manager = new RuntimeManager(() => engine)
  await manager.initialize('mihomo', {})
  await manager.connect(profile('Requested'))
  assert.equal(manager.getCurrentProfile().selectedProxy, 'EngineFallback')
  const previous = manager.getCurrentProfileHash()
  assert.equal(await manager.updateProfile(profile('Updated')), 'hot')
  assert.notEqual(manager.getCurrentProfileHash(), previous)
  assert.equal(manager.getCurrentProfile().selectedProxy, 'Updated')
  await manager.dispose()
})

function balancerFixture(t) {
  const { NodeBalancer } = require('../dist/balancer/NodeBalancer')
  const timers = new Set()
  const probes = []
  const selected = []
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    assert.equal(ms, 60_000)
    timers.add(callback)
    return callback
  })
  t.mock.method(globalThis, 'clearInterval', callback => timers.delete(callback))
  const balancer = new NodeBalancer({
    probe(name) {
      const probe = Promise.withResolvers()
      probes.push({ name, ...probe })
      return probe.promise
    },
  }, null)
  balancer.configure({ enabled: true })
  balancer.onSelect(name => selected.push(name))
  return { balancer, timers, probes, selected }
}

const finishRound = () => new Promise(resolve => setImmediate(resolve))

for (const late of ['success', 'same-name', 'failure', 'loss']) {
  test('balancer restart rejects an old probe: ' + late, async t => {
    const { balancer, probes, selected } = balancerFixture(t)
    balancer.start([late === 'same-name' ? 'B' : 'A'])
    balancer.stop()
    balancer.start(['B'])
    probes[1].resolve(70)
    await finishRound()
    const before = balancer.getState()
    assert.equal(before.currentBest, 'B')
    if (late === 'failure') probes[0].reject(Error('obsolete'))
    else probes[0].resolve(late === 'loss' ? null : 1)
    await finishRound()
    assert.deepEqual(balancer.getState(), before)
    assert.deepEqual(selected, ['B'])
    assert.deepEqual(before.nodes.map(n => [n.name, n.probeCount, n.latencyMs]), [['B', 1, 70]])
  })
}

test('stop clears the ranking and invalidates a manual round already in flight', async t => {
  const { balancer, probes, selected, timers } = balancerFixture(t)
  balancer.start(['A'])
  probes[0].resolve(9)
  await finishRound()
  assert.equal(balancer.getState().currentBest, 'A')
  const pending = balancer.probeAll(['B'])
  balancer.stop()
  probes[1].resolve(3)
  await pending
  assert.deepEqual(selected, ['A'])
  assert.deepEqual(balancer.getState().nodes, [])
  assert.equal(balancer.getState().currentBest, null)
  assert.equal(balancer.getState().lastRebalanceAt, null)
  assert.equal(timers.size, 0)
})

test('queued old timer cannot probe, new timer still owns its rounds', async t => {
  const { balancer, timers, probes, selected } = balancerFixture(t)
  balancer.start(['A'])
  const [old] = timers
  balancer.start(['B'])
  const [current] = timers
  assert.notEqual(current, old)
  old()
  assert.deepEqual(probes.map(p => p.name), ['A', 'B'])
  probes[0].resolve(1)
  await finishRound()
  assert.deepEqual(balancer.getState().nodes, [])
  assert.deepEqual(selected, [])
  probes[1].resolve(5)
  await finishRound()
  current()
  probes[2].resolve(6)
  await finishRound()
  assert.deepEqual([...timers], [current])
  assert.equal(balancer.getState().nodes[0].probeCount, 2)
  assert.deepEqual(selected, ['B'])
  balancer.stop()
  current()
  assert.equal(probes.length, 3)
})

test('only completed measurements create rows, including a manual probe while disabled', async t => {
  const { balancer, probes, selected } = balancerFixture(t)
  balancer.start(['A'])
  assert.deepEqual(balancer.getState().nodes, [])
  probes[0].reject(Error('probe unavailable'))
  await finishRound()
  assert.deepEqual(balancer.getState().nodes, [])
  balancer.stop()
  balancer.configure({ enabled: false })
  const manual = balancer.probeAll(['B'])
  probes[1].resolve(null)
  await manual
  assert.equal(balancer.getState().nodes[0].packetLoss, 1)
  assert.deepEqual(selected, [])
})

async function crashFixture(t) {
  const events = new (require('node:events').EventEmitter)()
  let state = 'idle'
  let retained
  let attempts = 0
  let reloads = 0
  const gate = Promise.withResolvers()
  const engine = {
    initialize: async () => {},
    on: (name, fn) => events.on(name, fn),
    getState: () => state,
    start: async input => { retained = input; state = 'running' },
    updateProfile: async input => { retained = input; reloads++; return 'hot' },
    stop: async () => { state = 'idle' },
    dispose: async () => { state = 'idle' },
    restart: async reason => {
      assert.equal(reason, 'crashed')
      attempts++
      state = 'idle'
      retained.selectedProxy = 'SLAVE-AUTO'
      await gate.promise
      state = 'running'
    },
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new RuntimeManager(() => engine)
  await manager.initialize('mihomo', {})
  await manager.connect(profile('A'))
  return {
    manager, gate, engine,
    crash() { state = 'crashed'; events.emit('stopped', { reason: 'crashed' }) },
    async advance(ms) {
      t.mock.timers.tick(ms)
      for (let i = 0; i < 20; i++) await Promise.resolve()
    },
    counts: () => [attempts, reloads],
  }
}

test('restart isolates temporary idle mutation and commits the accepted hash', async t => {
  const f = await crashFixture(t)
  const before = f.manager.getCurrentProfileHash()
  f.crash()
  await f.advance(1000)
  assert.equal(f.manager.getState(), 'idle')
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  assert.equal(f.manager.getCurrentProfileHash(), before)
  f.gate.resolve()
  await f.advance(0)
  assert.deepEqual(f.manager.getCurrentProfile(), profile())
  assert.notEqual(f.manager.getCurrentProfileHash(), before)
  assert.equal(await f.manager.updateProfile(profile()), 'none')
  assert.equal(await f.manager.updateProfile(profile('A')), 'hot')
  assert.equal(f.manager.getCurrentProfileHash(), before)
  assert.deepEqual(f.counts(), [1, 1])
})

test('restart after reload uses the latest accepted engine profile and coalesces duplicate crash signals', async t => {
  const f = await crashFixture(t)
  const next = profile('B')
  next.generatorSettings.mixedPort++
  await f.manager.updateProfile(next)
  f.crash()
  f.crash()
  await f.advance(1000)
  f.gate.resolve()
  await f.advance(0)
  await f.advance(32000)
  assert.deepEqual(f.counts(), [1, 1])
  next.selectedProxy = 'SLAVE-AUTO'
  assert.deepEqual(f.manager.getCurrentProfile(), next)
  assert.equal(await f.manager.updateProfile(next), 'none')
})

for (const action of ['disconnect', 'dispose', 'connect']) {
  for (const rejected of [true, false]) {
    test(`retired restart before ${action}, rejected=${rejected}`, async t => {
      const f = await crashFixture(t)
      const before = f.manager.getCurrentProfileHash()
      f.crash()
      await f.advance(1000)
      const hold = deferred()
      const method = { disconnect:'stop', dispose:'dispose', connect:'start' }[action]
      const original = f.engine[method]
      let entered = false
      f.engine[method] = async (...args) => {
        entered = true
        await hold.promise
        await original(...args)
      }
      const pending = action === 'connect' ? f.manager.connect(profile('B')) : f.manager[action]()
      if (rejected) f.gate.reject(new Error('synthetic restart failure'))
      else f.gate.resolve()
      await f.advance(0)
      assert.equal(entered, true)
      assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
      assert.equal(f.manager.getCurrentProfileHash(), before)
      hold.resolve()
      await pending
      await f.advance(32000)
      assert.deepEqual(f.counts(), [1, 0])
      assert.deepEqual(f.manager.getCurrentProfile(), action === 'connect' ? profile('B') : null)
    })
  }
}

test('rejected restarts keep last confirmation and exhaust the existing attempt budget', async t => {
  const f = await crashFixture(t)
  const limit = require('@slave-vpn/shared').VPN.RECONNECT_ATTEMPTS
  const before = f.manager.getCurrentProfileHash()
  f.crash()
  await f.advance(1000)
  f.gate.reject(new Error('synthetic restart failure'))
  await f.advance(0)
  for (let i = 0; i <= limit; i++) await f.advance(32000)
  assert.deepEqual(f.counts(), [limit, 0])
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  assert.equal(f.manager.getCurrentProfileHash(), before)
  await f.manager.connect(profile('B'))
  assert.deepEqual(f.manager.getCurrentProfile(), profile('B'))
})

test('a crash before restart settles consumes another attempt without publishing the failed input', async t => {
  const f = await crashFixture(t)
  const restart = f.engine.restart
  f.engine.restart = async reason => {
    await restart(reason)
    if (f.counts()[0] === 1) f.crash()
  }
  f.crash()
  await f.advance(1000)
  f.gate.resolve()
  await f.advance(0)
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  await f.advance(2000)
  assert.deepEqual(f.counts(), [2, 0])
  assert.deepEqual(f.manager.getCurrentProfile(), profile())
  assert.equal(await f.manager.updateProfile(profile()), 'none')
})

test('cleanup stopped signal during manual connect cannot restart the healthy new profile', async t => {
  const f = await crashFixture(t)
  f.crash()
  const stop = f.engine.stop
  f.engine.stop = async () => { f.crash(); await stop() }
  await f.manager.connect(profile('B'))
  f.gate.resolve()
  await f.advance(32000)
  assert.deepEqual(f.counts(), [0, 0])
  assert.deepEqual(f.manager.getCurrentProfile(), profile('B'))
})

test('root adverse: rejected connect while running must not prevent next crash recovery', async t => {
  const f = await crashFixture(t)
  f.engine.start = async () => { throw new Error('Cannot start engine in state: running') }
  await assert.rejects(f.manager.connect(profile('B')), /Cannot start engine/)
  assert.equal(f.manager.getState(), 'running')
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [1, 0])
  assert.equal(f.manager.getState(), 'running')
})

test('root adverse: failed replacement after crash does not restart retired engine profile', async t => {
  const f = await crashFixture(t)
  f.crash()
  f.engine.start = async () => { f.crash(); throw new Error('partial new start failed') }
  await assert.rejects(f.manager.connect(profile('B')), /partial new start failed/)
  f.gate.resolve()
  await f.advance(32000)
  assert.deepEqual(f.counts(), [0, 0])
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  assert.equal(f.manager.getState(), 'crashed')
})

test('root adverse2: superseded accepted update followed by rejected connect and crash', async t => {
  const f = await crashFixture(t)
  const update = f.engine.updateProfile
  const hold = deferred()
  let entered = false
  f.engine.updateProfile = async input => {
    entered = true
    await hold.promise
    return update(input)
  }
  const b = profile('B')
  b.generatorSettings.mixedPort++
  const pending = f.manager.updateProfile(b)
  await f.advance(0)
  assert.equal(entered, true)
  f.engine.start = async () => { throw new Error('Cannot start engine in state: running') }
  const rejected = assert.rejects(f.manager.connect(profile('C')), /Cannot start engine/)
  hold.resolve()
  assert.equal(await pending, 'none')
  await rejected
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [1, 1])
  b.selectedProxy = 'SLAVE-AUTO'
  assert.deepEqual(f.manager.getCurrentProfile(), b)
  assert.equal(await f.manager.updateProfile(b), 'none')
})
test('root adverse2: superseded accepted start followed by rejected connect and crash', async t => {
  const f = await crashFixture(t)
  f.crash()
  const original = f.engine.start
  const hold = deferred()
  let entered = false
  let starts = 0
  f.engine.start = async input => {
    starts++
    if (starts > 1) throw new Error('Cannot start engine in state: running')
    entered = true
    await hold.promise
    return original(input)
  }
  const b = profile('B')
  b.generatorSettings.mixedPort++
  const pending = f.manager.connect(b)
  await f.advance(0)
  assert.equal(entered, true)
  const rejected = assert.rejects(f.manager.connect(profile('C')), /Cannot start engine/)
  hold.resolve()
  await pending
  await rejected
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [1, 0])
  b.selectedProxy = 'SLAVE-AUTO'
  assert.deepEqual(f.manager.getCurrentProfile(), b)
  assert.equal(await f.manager.updateProfile(b), 'none')
})

test('root adverse3: public same-hash request must reconcile a different accepted engine input', async t => {
  const f = await crashFixture(t)
  const update = f.engine.updateProfile
  const hold = deferred()
  let entered = false
  f.engine.updateProfile = async input => {
    entered = true
    await hold.promise
    return update(input)
  }
  const b = profile('B')
  b.generatorSettings.mixedPort++
  const pending = f.manager.updateProfile(b)
  await f.advance(0)
  assert.equal(entered, true)
  f.engine.start = async () => { throw new Error('Cannot start engine in state: running') }
  const rejected = assert.rejects(f.manager.connect(profile('C')), /Cannot start engine/)
  hold.resolve()
  assert.equal(await pending, 'none')
  await rejected
  assert.deepEqual(f.manager.getCurrentProfile(), profile('A'))
  assert.equal(await f.manager.updateProfile(profile('A')), 'hot')
  assert.deepEqual(f.counts(), [0, 2])
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.manager.getCurrentProfile(), profile())
})
test('root adverse3: equal actual input returning none must preserve engine reference for later fallback', async t => {
  const f = await crashFixture(t)
  const update = f.engine.updateProfile
  const hold = deferred()
  let entered = false
  f.engine.updateProfile = async input => {
    entered = true
    await hold.promise
    return update(input)
  }
  const b = profile('B')
  b.generatorSettings.mixedPort++
  const pending = f.manager.updateProfile(b)
  await f.advance(0)
  assert.equal(entered, true)
  f.engine.start = async () => { throw new Error('Cannot start engine in state: running') }
  const rejected = assert.rejects(f.manager.connect(profile('C')), /Cannot start engine/)
  hold.resolve()
  assert.equal(await pending, 'none')
  await rejected
  f.engine.updateProfile = async () => 'none'
  assert.equal(await f.manager.updateProfile(b), 'none')
  assert.deepEqual(f.manager.getCurrentProfile(), b)
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [1, 1])
  b.selectedProxy = 'SLAVE-AUTO'
  assert.deepEqual(f.manager.getCurrentProfile(), b)
})

test('failed cleanup during manual replacement cannot restart the crashed input', async t => {
  const { MihomoEngine } = require('../dist/mihomo/MihomoEngine')
  const engine = new MihomoEngine()
  const starts = []
  engine.initialize = async () => {}
  engine.start = async input => {
    starts.push(input.selectedProxy)
    engine.currentProfile = input
    engine.fsm.forceReset()
    engine.fsm.transition('starting')
    engine.fsm.transition('running')
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const manager = new RuntimeManager(() => engine)
  await manager.initialize('mihomo', {})
  await manager.connect(profile('A'))
  const hash = manager.getCurrentProfileHash()
  engine.onProcessExit('crashed', 1)
  engine.finalMaskSidecars.push({ stop: async () => { throw new Error('cleanup failed') } })
  engine.processManager.kill = async () => engine.onProcessExit('crashed', 1)
  await assert.rejects(manager.connect(profile('B')), /cleanup failed/)
  assert.equal(manager.getState(), 'error')
  t.mock.timers.tick(1000)
  for (let i = 0; i < 30; i++) await Promise.resolve()
  assert.deepEqual(starts, ['A'])
  assert.equal(manager.getState(), 'error')
  assert.deepEqual(manager.getCurrentProfile(), profile('A'))
  assert.equal(manager.getCurrentProfileHash(), hash)
})

test('late crash after rejected cleanup stays retired until a fresh connect owns recovery', async t => {
  const f = await crashFixture(t)
  const stop = f.engine.stop
  f.crash()
  f.engine.stop = async () => { throw new Error('cleanup failed') }
  await assert.rejects(f.manager.connect(profile('B')), /cleanup failed/)
  f.crash()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [0, 0])
  f.engine.stop = stop
  await f.manager.connect(profile('C'))
  assert.deepEqual(f.manager.getCurrentProfile(), profile('C'))
  f.crash()
  f.gate.resolve()
  await f.advance(1000)
  assert.deepEqual(f.counts(), [1, 0])
  assert.equal(f.manager.getState(), 'running')
  assert.deepEqual(f.manager.getCurrentProfile(), profile('SLAVE-AUTO'))
})

for (const mode of ['latency', 'balanced', 'stability']) {
  test('latest measured loss excludes stale successful latency: ' + mode, async () => {
    const { NodeBalancer } = require('../dist/balancer/NodeBalancer')
    let values = { A: 10, B: 50 }
    const balancer = new NodeBalancer({ probe: async name => values[name] }, null)
    balancer.configure({ enabled: true, mode })
    await balancer.probeAll(['A', 'B'])
    assert.equal(balancer.getState().nodes.find(n => n.name === 'A').latencyMs, 10)
    values = { A: null, B: 60 }
    await balancer.probeAll(['A', 'B'])
    const failed = balancer.getState().nodes.find(n => n.name === 'A')
    assert.equal(failed.latencyMs, null)
    assert.equal(failed.packetLoss, 0.5)
    assert.equal(failed.probeCount, 2)
    assert.equal(balancer.getState().currentBest, 'B')
    values = { A: 7, B: 60 }
    await balancer.probeAll(['A', 'B'])
    const recovered = balancer.getState().nodes.find(n => n.name === 'A')
    assert.equal(recovered.latencyMs, 7)
    assert.equal(recovered.probeCount, 3)
    if (mode === 'latency') assert.equal(balancer.getState().currentBest, 'A')
  })
}

test('rejected probe remains no measurement rather than an observed loss', async () => {
  const { NodeBalancer } = require('../dist/balancer/NodeBalancer')
  let fail = false
  const balancer = new NodeBalancer({ probe: async () => {
    if (fail) throw Error('synthetic unavailable')
    return 8
  } }, null)
  balancer.configure({ enabled: false })
  await balancer.probeAll(['A'])
  const before = balancer.getState()
  fail = true
  await balancer.probeAll(['A'])
  assert.deepEqual(balancer.getState(), before)
})
