import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Pin the same AAR used in the Android Wi-Fi/LTE acceptance runs. In particular,
// a successful APK build must not silently drop the FinalMask helper or NAT64.
const path = new URL('../apps/android/libs/clashbox.aar', import.meta.url)
const expected = '683555bf7408dd87ee2435b48d1ff4a0575b6b6f477475e8597864eabe71311d'
const actual = createHash('sha256').update(readFileSync(path)).digest('hex')
if (actual !== expected) {
  throw new Error(`Android AAR mismatch: expected ${expected}, got ${actual}`)
}
console.log('[android-core] PASS: accepted v1.19.30-slave.8-xray AAR')
