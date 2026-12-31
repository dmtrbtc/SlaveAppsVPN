import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type { ScenarioId } from '@slave-vpn/routing'

const require = createRequire(import.meta.url)
const { listScenarios, composeScenarios, RoutingPipeline } = require('@slave-vpn/routing') as typeof import('@slave-vpn/routing')
const { generateMihomoConfig } = require('../dist/cjs/index.js') as typeof import('../src/index.js')
const { load: loadYaml } = require('js-yaml') as { load: (s: string) => unknown }

// A DNS routing target is a canonical hostname, not a URL path, port, address,
// wildcard or keyword. Test the actual built-in rules and emitted compiler
// list, independent of the UI input parser/predictor.
function canonicalHost(value: string): boolean {
  const labels = value.split('.')
  if (value.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/[a-z]/.test(labels.at(-1)!)) return false
  try { return new URL(`http://${value}`).hostname === value } catch { return false }
}

const fixture = { subscriptionYaml: 'proxies: [{name: fixture, type: vless, server: node.example.net, port: 443, uuid: 00000000-0000-4000-8000-000000000001, tls: true}]',
  vpnMode: 'custom' as const, settings: { tunEnabled: false, tunStack: 'gvisor' as const, fakeIpEnabled: true, dnsOverHttps: 'https://dns.example.net/dns-query', fallbackDns: ['192.0.2.1'], mixedPort: 7890 }, apiPort: 9090, apiSecret: 'fixture' }
function emittedRules(ids: readonly ScenarioId[]): string[] {
  const result = new RoutingPipeline().process(composeScenarios(ids).policy)
  assert.equal(result.validation.valid, true)
  const generated = generateMihomoConfig({ ...fixture, routingPolicy: result.policy })
  const parsed = loadYaml(generated) as { rules: string[] }
  assert.ok(Array.isArray(parsed.rules) && parsed.rules.every(x => typeof x === 'string'))
  return parsed.rules
}

for (const scenario of listScenarios()) {
  test(`built-in ${scenario.id}: all raw domain rules and final Mihomo domain rules are host-only`, () => {
    for (const rule of scenario.rules) {
      if (rule.target.type === 'domain' || rule.target.type === 'domain_suffix') assert.ok(canonicalHost(rule.target.value), `${scenario.id}: malformed raw domain ${rule.target.value}`)
    }
    for (const rule of emittedRules([scenario.id])) {
      if (/^DOMAIN(?:-SUFFIX)?,/.test(rule)) assert.ok(canonicalHost(rule.split(',')[1]!), `${scenario.id}: malformed emitted domain ${rule}`)
    }
  })
}

test('all built-in scenarios combined and blocked-mode combination emit only valid DNS hosts', () => {
  for (const ids of [listScenarios().map(x => x.id), ['smart-russia-bypass', 'ai-services'] as const]) {
    for (const rule of emittedRules(ids)) {
      if (/^DOMAIN(?:-SUFFIX)?,/.test(rule)) assert.ok(canonicalHost(rule.split(',')[1]!), `malformed emitted domain ${rule}`)
    }
  }
})

test('AI services preserve Copilot host and Gemini rules without blanket Bing or URL path', () => {
  const rules = emittedRules(['ai-services'])
  assert.ok(rules.includes('DOMAIN-SUFFIX,copilot.microsoft.com,SLAVE-SELECT'))
  assert.ok(rules.includes('GEOSITE,google-gemini,SLAVE-SELECT'))
  assert.ok(rules.includes('DOMAIN-SUFFIX,accounts.google.com,SLAVE-SELECT'))
  assert.ok(!rules.some(r => /^DOMAIN(?:-SUFFIX)?,(?:bing\.com(?:\/|,)|google\.com,)/.test(r)), 'do not proxy all Bing/Google or path-shaped domains')
  assert.equal(rules.at(-1), 'MATCH,DIRECT')
})
