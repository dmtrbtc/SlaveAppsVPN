/** UI publication correlation only; no native evidence, IPC or route decision.
 *
 * The future common route-check page must acquire a fresh ticket on every
 * submitted host, and invalidate on input/context/lifecycle/navigation changes.
 * Both UNKNOWN and PREDICTED responses must pass this same check immediately
 * before synchronous publication; do not await or invoke other callbacks in
 * between. The platform adapter still owns native provenance/evidence checks,
 * and the caller still owns schema validation and sanitized result rendering.
 */
export interface RoutePreviewPublicationTicket {
  readonly requestId: string
}

function opaqueRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 &&
    value.trim() === value && /^[a-zA-Z0-9_-]+$/.test(value)
}

export function createRoutePreviewPublicationGate() {
  let latest: RoutePreviewPublicationTicket | undefined
  return {
    begin(requestId: string): RoutePreviewPublicationTicket {
      latest = undefined
      if (!opaqueRequestId(requestId)) throw new Error('Invalid route preview request ID')
      const ticket = Object.freeze({ requestId })
      latest = ticket
      return ticket
    },
    invalidate(): void { latest = undefined },
    canPublish(ticket: RoutePreviewPublicationTicket, response: unknown): boolean {
      if (latest !== ticket || !response || typeof response !== 'object') return false
      try {
        // Only correlation metadata; never invoke result getters or accept
        // inherited claims. Descriptor traps can reenter begin/invalidate, so
        // recheck our local ticket after every such access before returning.
        const id = Object.getOwnPropertyDescriptor(response, 'requestId')
        const kind = Object.getOwnPropertyDescriptor(response, 'kind')
        return !!id && 'value' in id && id.value === ticket.requestId &&
          !!kind && 'value' in kind && (kind.value === 'UNKNOWN' || kind.value === 'PREDICTED') &&
          latest === ticket
      } catch { return false }
    },
  }
}
