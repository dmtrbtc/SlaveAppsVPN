import type { MihomoApiClient } from '../mihomo/MihomoApiClient'

export class StartupCancelled extends Error {
  constructor() { super('Engine startup cancelled') }
}

// One monotonic budget for polling, version discovery and initial selection.
// Abort the real HTTP request and also bound clients that ignore the signal.
export class Startup {
  private readonly controller = new AbortController()
  private readonly signal: AbortSignal = this.controller.signal
  private deadline = Infinity
  private timer?: NodeJS.Timeout

  constructor(private readonly timeoutMessage: string) {}

  cancel(reason: Error = new StartupCancelled()): void {
    this.controller.abort(reason)
    this.finish()
  }

  finish(): void {
    clearTimeout(this.timer)
  }

  check(): void {
    if (performance.now() >= this.deadline) this.cancel(new Error(this.timeoutMessage))
    this.signal.throwIfAborted()
  }

  async request<T>(send: (signal: AbortSignal) => Promise<T>): Promise<T> {
    this.check()
    let rejectAbort: (reason: unknown) => void
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    const abort = () => rejectAbort(this.signal.reason)
    this.signal.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([send(this.signal), aborted])
    } finally {
      this.signal.removeEventListener('abort', abort)
      this.check()
    }
  }

  begin(timeoutMs: number): void {
    this.check()
    this.deadline = performance.now() + timeoutMs
    this.timer = setTimeout(() => this.cancel(new Error(this.timeoutMessage)), timeoutMs)
  }

  async waitForApi(api: MihomoApiClient, timeoutMs: number): Promise<void> {
    this.begin(timeoutMs)
    while (!await this.request(signal => api.isAlive(signal))) {
      let poll: NodeJS.Timeout | undefined
      try {
        await this.request<void>(() => new Promise(resolve => { poll = setTimeout(resolve, 500) }))
      } finally {
        clearTimeout(poll)
      }
    }
  }
}
