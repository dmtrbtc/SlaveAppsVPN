import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Pin the same AAR used in the Android Wi-Fi/LTE acceptance runs. In particular,
// a successful APK build must not silently drop the FinalMask helper or NAT64.
const path = new URL('../apps/android/libs/clashbox.aar', import.meta.url)
const expected = 'd06ff20306ccc255f36248e9cbb80cc59ac96460cf5daa9046aff2e2e50d503d'
const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
if (actual !== expected) {
  throw new Error(`Android AAR mismatch: expected ${expected}, got ${actual}`)
}
console.log('[android-core] PASS: accepted v1.19.30-slave.7-xray AAR')
