import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyProxyFailure } from '../src/diagnostics/classifyProxyFailure.ts'

const cases = [
  ['context deadline exceeded', 'timeout'],
  ['connect error: all DNS requests failed: context deadline exceeded', 'dns'],
  ['net/http: TLS handshake timeout', 'tls'],
  ['connect: network is unreachable', 'network_unreachable'],
  ['read: connection reset by peer', 'connection_reset'],
  ['Selector update error: proxy not exist', 'selector'],
  ['REALITY handshake failed: nil ecdheKey', 'reality'],
  ['failed to use encryption: empty nfsPKeysBytes', 'encryption'],
  ['lookup node.example: no such host', 'dns'],
  ['connect: connection refused', 'connection_refused'],
  ['invalid flow xtls-rprx-direct', 'flow'],
  ['tls: failed to verify certificate', 'tls'],
  ['authentication failed', 'authentication'],
  ['wintun access denied', 'tun'],
] as const

for (const [line, code] of cases) {
  test(`classifies ${code}`, () => assert.equal(classifyProxyFailure(line)?.code, code))
}

test('does not echo sensitive engine text into the user message', () => {
  const classified = classifyProxyFailure('authentication failed token=synthetic-secret')
  assert.equal(classified?.code, 'authentication')
  assert.equal(classified?.userMessage.includes('synthetic-secret'), false)
})

const announcements = [
  ['mldsa65-verify supported', 'reality'],
  ['mldsa65-verify initialized', 'reality'],
  ['mldsa65 verification succeeded', 'reality'],
  ['certificate verified successfully', 'tls'],
  ['TLS certificate verification enabled', 'tls'],
  ['TLS verify configured', 'tls'],
  ['AEAD handshake ok', 'authentication'],
  ['AEAD decrypt successful', 'authentication'],
  ['REALITY handshake successful', 'reality'],
  ['uTLS handshake completed', 'reality'],
] as const

for (const [phrase, originalCode] of announcements) {
  test(`accepts an exact informational line for ${phrase}`, () => {
    for (const prefix of ['', 'INFO ', '[INFO] ']) {
      assert.equal(classifyProxyFailure(prefix + phrase), null)
      assert.equal(classifyProxyFailure(` \t${prefix.toLowerCase()}${phrase.toUpperCase()}\r\n`), null)
    }
  })

  test(`keeps diagnostic context around ${phrase}`, () => {
    for (const line of [
      `ERROR ${phrase}`,
      `[WARN] ${phrase}`,
      `[ERROR] INFO ${phrase}`,
      `INFO  ${phrase}`,
      `INFO ${phrase}: connection refused`,
      `${phrase}\ncontext deadline exceeded`,
    ]) {
      assert.equal(classifyProxyFailure(line)?.code, originalCode)
    }
    const mixed = classifyProxyFailure(`[INFO] ${phrase}; DNS resolve failed: synthetic.invalid`)
    assert.equal(mixed?.code, 'dns')
    assert.equal(mixed?.userMessage.includes('synthetic.invalid'), false)
  })
}

test('retains existing TLS handshake messages and ambiguous failures', () => {
  for (const detail of ['timeout', 'failed']) {
    assert.deepEqual(classifyProxyFailure(`net/http: TLS handshake ${detail}`), {
      code: 'tls',
      userMessage: 'Не удалось завершить TLS-рукопожатие.',
    })
  }
  assert.equal(classifyProxyFailure('INFO REALITY handshake unsuccessful')?.code, 'reality')
  assert.equal(classifyProxyFailure('AEAD decrypt failed')?.code, 'authentication')
  assert.equal(classifyProxyFailure('certificate verification failed')?.code, 'tls')
  assert.equal(classifyProxyFailure('invalid mldsa65 counter=0')?.code, 'reality')
  assert.equal(classifyProxyFailure('remote error: tls: illegal parameter'), null)
})
