/** Android route-preview boundary for the currently bundled native core.
 *
 * No accepted effective-rules/config/selector/admission evidence is exported
 * by this APK's native plugin. Do not infer native acceptance from renderer
 * settings, compiled YAML, getStatus/current leaf, reconnectCached or a
 * successful void connect/setMode response. This adapter cannot predict a
 * route yet, so it only returns sanitized UNKNOWN and performs no native
 * calls, IO, probes or persistence. It is not a native attestation source.
 *
 * Internal only until the shared preview contract is wired. A future native
 * capability must validate the exact accepted generation and context under
 * the lifecycle lock, using the shared P2 provenance/final-delivery checks.
 */
export interface AndroidRoutePreviewRequest {
  requestId: string
  /** Canonical ASCII hostname; the UI input parser is a separate boundary. */
  hostname: string
}

export type AndroidRoutePreviewResult = Readonly<{
  requestId: string
  kind: 'UNKNOWN'
  reason: 'native-evidence-unavailable' | 'invalid-host' | 'payload-unverified' | 'stale'
}>

function unknown(requestId: string, reason: AndroidRoutePreviewResult['reason']): AndroidRoutePreviewResult {
  return Object.freeze({ requestId, kind: 'UNKNOWN', reason })
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 &&
    value.trim() === value && /^[a-zA-Z0-9_-]+$/.test(value)
}

// Validate rather than normalize. This is the narrow IPC input contract, not
// the UI's pasted-URL parser. URL constructor is syntax-only, no lookup/IO.
function isCanonicalHostname(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 253 || value.trim() !== value) return false
  const labels = value.split('.')
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || !/[a-z]/.test(labels.at(-1)!)) return false
  try { return new URL(`http://${value}`).hostname === value } catch { return false }
}

/** Never read getters, prototype data or caller-supplied native context.
 * Invalid requests have an empty ID if there is no safe correlation token. */
function validateRequest(input: unknown): AndroidRoutePreviewResult {
  let requestId = ''
  try {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return unknown(requestId, 'payload-unverified')
    const proto = Object.getPrototypeOf(input)
    if (proto !== Object.prototype && proto !== null) return unknown(requestId, 'payload-unverified')
    const id = Object.getOwnPropertyDescriptor(input, 'requestId')
    if (!id || !('value' in id) || !isRequestId(id.value)) return unknown(requestId, 'payload-unverified')
    requestId = id.value
    const keys = Reflect.ownKeys(input)
    if (keys.length !== 2 || !keys.includes('requestId') || !keys.includes('hostname')) return unknown(requestId, 'payload-unverified')
    const host = Object.getOwnPropertyDescriptor(input, 'hostname')
    if (!host || !('value' in host)) return unknown(requestId, 'payload-unverified')
    if (!isCanonicalHostname(host.value)) return unknown(requestId, 'invalid-host')
    return unknown(requestId, 'native-evidence-unavailable')
  } catch { return unknown(requestId, 'payload-unverified') }
}

/** Each future bridge instance owns this local ticket. It is only a request
 * supersession guard, never a native generation or proof of applied state. */
export function createAndroidRoutePreview() {
  let latest = Symbol()
  return {
    async preview(input: unknown): Promise<AndroidRoutePreviewResult> {
      const ticket = Symbol()
      latest = ticket
      const result = validateRequest(input)
      // Allow another request/invalidation before this async result is delivered.
      // No timer, native status polling or other external work is scheduled.
      await Promise.resolve()
      return ticket === latest ? result : unknown(result.requestId, 'stale')
    },
    invalidate(): void { latest = Symbol() },
  }
}
