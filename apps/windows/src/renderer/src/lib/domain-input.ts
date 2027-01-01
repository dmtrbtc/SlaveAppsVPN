// Local, deterministic input parsing for the routing UI. This does not resolve,
// fetch, or probe a domain and deliberately does not infer a registrable domain.
const MAX_INPUT_LENGTH = 8192
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const AUTHORITY_FORBIDDEN = /[\s\p{C}%@[\]\\]/u
const INPUT_FORBIDDEN = /[^\x20-\x7e\x80-\u{10ffff}]|\\/u

function cleaned(input: string): string | null {
  if (typeof input !== 'string' || input.length > MAX_INPUT_LENGTH) return null
  // Pasted outer whitespace (including CR/LF/tab) is intentionally trimmed.
  // Reject remaining raw ASCII controls/backslashes; never recover embedded
  // controls by stripping them inside a URL or DNS name.
  const text = input.trim()
  return text && !INPUT_FORBIDDEN.test(text) ? text : null
}

function canonicalHostname(url: URL): string | null {
  // WHATWG URL does IDN-to-ASCII conversion and lowercases special-scheme hosts.
  // A DNS absolute-name root dot is equivalent to the unqualified hostname.
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  if (!host || host.length > 253 || !host.includes('.')) return null
  if (/^[0-9.]+$/.test(host)) return null // includes WHATWG-canonical IPv4/shorthand
  if (!host.split('.').every(label => DNS_LABEL.test(label))) return null
  return host
}

function parseBareDomain(text: string): string | null {
  // Only a DNS name here: no path, colon/port, wildcard, or URL authority.
  if (!text || AUTHORITY_FORBIDDEN.test(text) || /[:/?#*]/.test(text)) return null
  try {
    const url = new URL(`https://${text}`)
    return canonicalHostname(url)
  } catch {
    return null
  }
}

/** Bare domain or explicit full HTTP(S) URL -> exact canonical ASCII hostname. */
export function parseRoutingDomainInput(input: string): string | null {
  const text = cleaned(input)
  if (text === null) return null
  if (!/^https?:\/\//i.test(text)) return parseBareDomain(text)

  // Reject ambiguous authorities BEFORE WHATWG recovery/normalization. In
  // particular URL.username/password are empty for "https://@example.com/".
  // Credentials, percent-encoded host text, IPv6 literals and empty/non-numeric
  // ports are not supported domain inputs; native URL rejects out-of-range ports.
  const authority = /^https?:\/\/([^/?#]+)/i.exec(text)?.[1]
  if (!authority || AUTHORITY_FORBIDDEN.test(authority) ||
      !/^[^:]+(?::[0-9]+)?$/.test(authority)) return null

  try {
    const url = new URL(text)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username || url.password) return null
    // URL.hostname excludes port, path, query and fragment; never retain them.
    return canonicalHostname(url)
  } catch {
    return null
  }
}

/**
 * Legacy "Свои правила" editor only: preserve explicit *.host convenience
 * when suffix is already selected. Never change selection or broaden an exact
 * request. The new Stage 5 site checker uses parseRoutingDomainInput directly.
 */
export function parseCustomRuleDomainInput(
  input: string,
  matchType: 'exact' | 'suffix',
): string | null {
  const text = cleaned(input)
  if (text === null) return null
  if (text.startsWith('*.')) {
    return matchType === 'suffix' ? parseBareDomain(text.slice(2)) : null
  }
  return parseRoutingDomainInput(text)
}

/**
 * Compare the new canonical input against literal stored values only.
 * Legacy Unicode target values are still transmitted raw to the engines/DNS
 * policy: treating them as aliases here could block adding a corrected ASCII
 * rule. Do not migrate, normalize, or mutate any prior entry in this editor.
 */
export function hasStoredRoutingDomainRule(
  rules: readonly { domain: string; matchType: 'exact' | 'suffix' }[],
  canonicalDomain: string,
  matchType: 'exact' | 'suffix',
): boolean {
  return rules.some(rule => rule.domain === canonicalDomain && rule.matchType === matchType)
}
