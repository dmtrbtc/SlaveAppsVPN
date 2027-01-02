const { test } = require('node:test')
const assert = require('node:assert/strict')
const { HealthMonitor } = require('../dist/mihomo/HealthMonitor')

function fixture() {
  const emitted = []
  const monitor = new HealthMonitor(() => true, { isAlive: async () => true }, {
    emit: (name, payload) => emitted.push([name, payload]),
  }, 30_000)
  monitor.configure({ mixedPort: 7890 })
  monitor.checkTun = async () => true
  return { monitor, emitted }
}

test('successful hostname connectivity proves runtime DNS despite c-ares failure', async () => {
  const { monitor, emitted } = fixture()
  monitor.checkConnectivity = async () => true
  let dnsChecks = 0
  monitor.checkDns = async () => { dnsChecks++; return false }
  await monitor.runChecks()
  assert.equal(monitor.getHealth().connectivityOk, true)
  assert.equal(monitor.getHealth().dnsOk, true)
  assert.equal(emitted.at(-1)[1].health.dnsOk, true)
  assert.equal(dnsChecks, 0)
})

test('DNS remains failed when neither end-to-end nor resolver probe succeeds', async () => {
  const { monitor } = fixture()
  monitor.checkConnectivity = async () => false
  monitor.checkDns = async () => false
  await monitor.runChecks()
  assert.equal(monitor.getHealth().dnsOk, false)
})

test('startup connectivity failure is retried promptly instead of waiting for the normal interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const { monitor } = fixture()
  let attempts = 0
  monitor.checkConnectivity = async () => ++attempts > 1
  monitor.checkDns = async () => false
  monitor.start()
  await new Promise(setImmediate)
  assert.equal(attempts, 1)
  assert.equal(monitor.getHealth().connectivityOk, false)
  t.mock.timers.tick(1_000)
  await new Promise(setImmediate)
  assert.equal(attempts, 2)
  assert.equal(monitor.getHealth().connectivityOk, true)
  monitor.stop()
})

test('late startup health result is discarded after stop', async () => {
  const { monitor } = fixture()
  let release
  let entered
  const started = new Promise(resolve => { entered = resolve })
  monitor.checkConnectivity = () => new Promise(resolve => { release = resolve; entered() })
  monitor.checkDns = async () => false
  monitor.start()
  await started
  monitor.stop()
  release(true)
  await new Promise(setImmediate)
  assert.equal(monitor.getHealth().checkedAt, 0)
})

test('connectivity check accepts an independent fallback endpoint', async t => {
  const http = require('node:http')
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(req.url.includes('cp.cloudflare.com') ? 204 : 503)
    res.end()
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const { monitor } = fixture()
  monitor.configure({ mixedPort: server.address().port })
  monitor.checkDns = async () => false
  await monitor.runChecks()
  assert.equal(monitor.getHealth().connectivityOk, true)
  assert.equal(monitor.getHealth().dnsOk, true)
  assert.equal(requests.length, 2)
})

for (const [name, Engine] of [
  ['mihomo', require('../dist/mihomo/MihomoEngine').MihomoEngine],
  ['singbox', require('../dist/engine/SingboxEngine').SingboxEngine],
]) {
  test(name + ' passes explicit TUN mode to health checks on each start', async t => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const engine = new Engine()
    let probes = 0
    let apiChecks = 0
    await engine.initialize({ workingDir: 'fixture', binaryPath: 'fixture', apiPort: 1, apiSecret: '',
      tunHooks: { checkTunAvailability: async () => { probes++; return false } } })
    engine.writeConfig = async () => {}
    engine.startFinalMaskSidecars = async () => {}
    engine.processManager.spawn = async () => {}
    engine.processManager.kill = async () => {}
    engine.processManager.isRunning = () => true
    engine.api.isAlive = async () => { apiChecks++; return true }
    engine.api.getVersion = async () => ({ version: 'test' })
    engine.trafficMonitor.start = () => {}
    engine.healthMonitor.checkConnectivity = async () => true
    for (const enabled of [true, false, true]) {
      const previous = probes
      const previousApi = apiChecks
      await engine.start({ subscriptionYaml: 'proxies: []', vpnMode: 'blocked',
        generatorSettings: { mixedPort: 7890, tunEnabled: enabled } })
      await new Promise(setImmediate)
      assert.equal(engine.getHealth().tunAvailable, enabled ? false : null)
      assert.equal(probes - previous, enabled ? 1 : 0)
      assert.ok(apiChecks - previousApi >= 2)
      await engine.stop()
    }
  })
}

test('enabled TUN cannot report presence without a hook or after hook failure', async () => {
  for (const tunHooks of [undefined, { checkTunAvailability: async () => { throw Error('unavailable') } }]) {
    const monitor = new HealthMonitor(() => true, { isAlive: async () => true }, { emit() {} }, 30000)
    monitor.configure({ mixedPort: 7890, tunEnabled: true, tunHooks })
    monitor.checkConnectivity = async () => true
    await monitor.runChecks()
    assert.equal(monitor.getHealth().tunAvailable, false)
  }
})
