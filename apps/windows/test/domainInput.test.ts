import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseRoutingDomainInput, parseCustomRuleDomainInput, hasStoredRoutingDomainRule } from '../src/renderer/src/lib/domain-input.ts'

const cases: [string, string, string | null][] = [
  ['ordinary bare hostname', 'example.com', 'example.com'],
  ['trim and lowercase', '  WWW.Example.COM  ', 'www.example.com'],
  ['pasted outer CR/LF/tab intentionally trimmed', '\r\n\tExample.COM\t\r\n', 'example.com'],
  ['non-whitespace raw control not trimmed', '\u0000example.com', null],
  ['HTTP with path, query and fragment', 'http://www.example.com/watch?id=x#part', 'www.example.com'],
  ['query-only HTTPS URL', 'https://real.example?next=ignored', 'real.example'],
  ['fragment-only HTTPS URL', 'https://real.example#section', 'real.example'],
  ['HTTP(S) case and valid port', 'HTTPS://Example.COM:8443/path', 'example.com'],
  ['native default port', 'https://example.com:443/', 'example.com'],
  ['valid port zero', 'http://example.com:0/', 'example.com'],
  ['raw fixture marker in path/query/fragment ignored', 'https://example.com/path@fixture?fixture=%40#other', 'example.com'],
  ['absolute DNS name', 'Example.COM.', 'example.com'],
  ['absolute DNS name in URL with port', 'https://Example.COM.:443/path', 'example.com'],
  ['Unicode hostname to canonical ASCII', 'сайт.рф', 'xn--80aswg.xn--p1ai'],
  ['Unicode URL hostname to ASCII', 'https://САЙТ.РФ/?q=fixture', 'xn--80aswg.xn--p1ai'],
  ['punycode input remains canonical', 'XN--80ASWG.XN--P1AI', 'xn--80aswg.xn--p1ai'],
  ['unicode separator normalized by native URL', 'example。com', 'example.com'],
  ['ASCII DNS hyphen in valid label', 'my-site.example.com', 'my-site.example.com'],
  ['multi-level suffix does not truncate', 'https://a.b.example.co.uk/?q=ignored', 'a.b.example.co.uk'],
  ['public-suffix-like hostname is not guessed or truncated', 'co.uk', 'co.uk'],
  ['userinfo authority rejects wrong-route bug', 'https://wrong.example:fixture@real.example/path', null],
  ['bare username authority rejects', 'https://wrong.example@real.example/path', null],
  ['empty userinfo rejects despite native URL username empty', 'https://@real.example/path', null],
  ['empty username and password delimiter rejects', 'https://:@real.example/', null],
  ['unsupported FTP rejects', 'ftp://example.com/path', null],
  ['unsupported file rejects', 'file://example.com/path', null],
  ['unsupported mailto rejects', 'mailto:example.com', null],
  ['protocol-relative rejects', '//example.com/path', null],
  ['malformed special-scheme authority rejects', 'https:////example.com/path', null],
  ['missing scheme slashes rejects', 'https:example.com', null],
  ['empty input rejects', '  ', null],
  ['bare path is not a DNS hostname', 'example.com/path', null],
  ['bare port requires HTTP(S) URL', 'example.com:443', null],
  ['negative port rejects', 'https://example.com:-1/', null],
  ['non-decimal port rejects', 'https://example.com:abc/', null],
  ['out-of-range port rejects', 'https://example.com:65536/', null],
  ['empty port rejects', 'https://example.com:/', null],
  ['multiple port delimiters reject', 'https://example.com:80:81/', null],
  ['port maximum accepted', 'https://example.com:65535/', 'example.com'],
  ['encoded authority host rejected, no ambiguity', 'https://%65xample.com/', null],
  ['backslash authority ambiguity rejects', 'https://wrong.example\\@real.example/', null],
  ['embedded CR/LF rejects', 'https://exa\nmple.com/', null],
  ['embedded tab rejects', 'https://exa\tmple.com/', null],
  ['Unicode format character in authority rejects', 'https://exa\u00admple.com/', null],
  ['whitespace within authority rejects', 'https://ex ample.com/', null],
  ['leading hyphen rejects', '-bad.example', null],
  ['trailing hyphen rejects', 'bad-.example', null],
  ['underscore label rejects', 'bad_name.example', null],
  ['empty label rejects', 'a..example.com', null],
  ['multiple trailing dots reject', 'example.com..', null],
  ['single label is not accepted by legacy domain contract', 'localhost', null],
  ['empty IPv6 literal rejects', 'https://[::1]/', null],
  ['dotted IPv4 literal rejects', '127.0.0.1', null],
  ['IPv4 shorthand rejected after native normalization', 'https://127.1/', null],
  ['IPv4 hex form rejects', 'https://0x7f.1/', null],
  ['wildcard rejected from exact site query', '*.example.com', null],
  ['63-character label accepted', `${'a'.repeat(63)}.example`, `${'a'.repeat(63)}.example`],
  ['64-character label rejects', `${'a'.repeat(64)}.example`, null],
  ['253-character full hostname accepted', Array(3).fill('a'.repeat(63)).join('.') + '.' + 'b'.repeat(61),
    Array(3).fill('a'.repeat(63)).join('.') + '.' + 'b'.repeat(61)],
  ['254-character full hostname rejects', Array(3).fill('a'.repeat(63)).join('.') + '.' + 'b'.repeat(62), null],
  ['bounded overly long pasted input rejects', 'https://example.com/' + 'a'.repeat(8192), null],
]

for (const [label, input, expected] of cases) {
  test(label, () => assert.equal(parseRoutingDomainInput(input), expected))
}

test('legacy suffix wildcard accepted without changing the saved scope', () => {
  assert.equal(parseCustomRuleDomainInput(' *.Example.COM ', 'suffix'), 'example.com')
})

test('legacy exact scope cannot silently strip wildcard', () => {
  assert.equal(parseCustomRuleDomainInput('*.example.com', 'exact'), null)
})

test('legacy wildcard is not a wrapper around a full URL', () => {
  assert.equal(parseCustomRuleDomainInput('*.https://example.com', 'suffix'), null)
  assert.equal(parseCustomRuleDomainInput('*.example.com/path', 'suffix'), null)
})

test('legacy exact and suffix accept same canonical DNS input independently', () => {
  assert.equal(parseCustomRuleDomainInput('https://Example.COM/?x=1', 'exact'), 'example.com')
  assert.equal(parseCustomRuleDomainInput('https://Example.COM/?x=1', 'suffix'), 'example.com')
})

test('legacy Unicode hostname parses to canonical ASCII for new input', () => {
  assert.equal(parseRoutingDomainInput('сайт.рф'), parseRoutingDomainInput('xn--80aswg.xn--p1ai'))
})

for (const matchType of ['exact', 'suffix'] as const) {
  test(`legacy Unicode stored rule cannot block corrected new ASCII rule (${matchType})`, () => {
    const stored = Object.freeze([Object.freeze({ domain: 'сайт.рф', matchType })])
    const newDomain = parseCustomRuleDomainInput('xn--80aswg.xn--p1ai', matchType)
    assert.equal(newDomain, 'xn--80aswg.xn--p1ai')
    assert.equal(hasStoredRoutingDomainRule(stored, newDomain!, matchType), false)
    assert.equal(stored[0].domain, 'сайт.рф')
  })

  test(`existing literal canonical ASCII duplicate is still blocked (${matchType})`, () => {
    const stored = Object.freeze([Object.freeze({ domain: 'xn--80aswg.xn--p1ai', matchType })])
    const newDomain = parseCustomRuleDomainInput('сайт.рф', matchType)
    assert.equal(newDomain, 'xn--80aswg.xn--p1ai')
    assert.equal(hasStoredRoutingDomainRule(stored, newDomain!, matchType), true)
    assert.equal(stored[0].domain, 'xn--80aswg.xn--p1ai')
  })

  test(`same ASCII hostname of a different explicit scope is not duplicate (${matchType})`, () => {
    const otherScope = matchType === 'exact' ? 'suffix' : 'exact'
    const stored = Object.freeze([Object.freeze({ domain: 'xn--80aswg.xn--p1ai', matchType: otherScope })])
    const newDomain = parseCustomRuleDomainInput('сайт.рф', matchType)
    assert.equal(newDomain, 'xn--80aswg.xn--p1ai')
    assert.equal(hasStoredRoutingDomainRule(stored, newDomain!, matchType), false)
  })
}

test('parsing does not need fetch or retain input URL parts', () => {
  const savedFetch = globalThis.fetch
  let fetchCalls = 0
  globalThis.fetch = (() => { fetchCalls++; throw new Error('unexpected network') }) as typeof fetch
  try {
    assert.equal(parseRoutingDomainInput('https://example.com:443/path?marker=fixture#fragment'), 'example.com')
    assert.equal(fetchCalls, 0)
  } finally { globalThis.fetch = savedFetch }
})

// Integration is verified against actual staged source; not a browser/UI run.
test('editor uses strict compatibility parser before settings mutation and keeps suffix default', () => {
  const source = readFileSync(new URL('../src/renderer/src/pages/RoutingPage.tsx', import.meta.url), 'utf8')
  const section = source.slice(source.indexOf('function UserRulesSection()'))
  const start = section.indexOf('const handleAdd = async () =>')
  const add = section.slice(start, section.indexOf('const handleRemove = async', start))
  assert.ok(/parseCustomRuleDomainInput\(domain, matchType\)/.test(add), 'the add handler uses the tested parser')
  assert.ok(/if \(d === null\)/.test(add), 'rejected input is checked before settings mutation')
  assert.ok(add.indexOf('if (d === null)') < add.indexOf('await persist(next,'))
  assert.ok(/useState<CustomRoutingRuleInfo\['matchType'\]>\('suffix'\)/.test(section), 'existing editor keeps suffix default')
})

test('editor compares literal stored domains through tested helper without migrating prior rules', () => {
  const source = readFileSync(new URL('../src/renderer/src/pages/RoutingPage.tsx', import.meta.url), 'utf8')
  assert.ok(/hasStoredRoutingDomainRule\(rules, d, matchType\)/.test(source), 'duplicates compare literal stored domain and unchanged scope')
  assert.ok(!/parseRoutingDomainInput\(r\.domain\)/.test(source), 'legacy raw stored domains must never be treated as canonical aliases')
  assert.ok(/const next = \[\.\.\.rules, \{ id: crypto\.randomUUID\(\), domain: d, matchType, action \}\]/.test(source), 'prior rules retained verbatim')
})
