#!/usr/bin/env node
/**
 * Downloads engine binaries into apps/windows/resources/bin/.
 *
 * Usage:
 *   node scripts/download-binaries.mjs            # download missing only
 *   node scripts/download-binaries.mjs --force    # re-download even if present
 *   node scripts/download-binaries.mjs --engine=singbox  # subset
 *
 * Engines covered:
 *   - mihomo     (https://github.com/MetaCubeX/mihomo)
 *   - sing-box   (https://github.com/SagerNet/sing-box)
 *   - xray       (https://github.com/XTLS/Xray-core)
 *   - wintun     (https://www.wintun.net) — TUN driver shared by both
 *
 * Each engine has a pinned version + asset name pattern. The script:
 *   1. Skips if binary already exists and hash matches (or --force not set)
 *   2. Downloads zip/gz from GitHub releases
 *   3. Extracts only the executable
 *   4. Optionally verifies SHA256 against a known good
 *
 * Designed for: postinstall (best-effort) + manual run (`pnpm download:binaries`).
 * On CI, run this before `electron-builder` so binaries end up in extraResources.
 */

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  copyFileSync,
  unlinkSync,
  rmSync,
} from 'fs'
import { createHash } from 'crypto'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'
import https from 'https'
import { MIHOMO_WINDOWS } from './engine-manifest.mjs'

// ─── Paths ────────────────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)
const REPO_ROOT = join(__dirname, '..')
const BIN_DIR = join(REPO_ROOT, 'apps', 'windows', 'resources', 'bin')
const RULES_DIR = join(REPO_ROOT, 'apps', 'windows', 'resources', 'rules')

// ─── Engine specs ─────────────────────────────────────────────────────────────
// Versions and checksums pinned for reproducibility. Update both when bumping
// an engine, and record the change in CHANGELOG.

const ENGINES = {
  mihomo: MIHOMO_WINDOWS,
  xray: {
    version: '26.11.9',
    url: 'https://github.com/XTLS/Xray-core/releases/download/v26.11.9/Xray-windows-64.zip',
    archive: 'zip',
    archiveMember: /(?:^|\/)xray\.exe$/,
    outName: 'xray.exe',
    archiveSha256: '1262522266337b824f07beb8e1375786b437683b3890105469088f8e17e0a69d',
    binarySha256: '1ca7a2cf61ba2c5d20b21a80d405b57933939751081cb289f07bd8ddf7cc3185',
  },
  singbox: {
    version: '1.13.12',
    url: 'https://github.com/SagerNet/sing-box/releases/download/v1.13.12/sing-box-1.13.12-windows-amd64.zip',
    archive: 'zip',
    // Digests pinned from the v1.13.12 release artifacts (2026-05-14 build);
    // any upstream artifact replacement will now fail the download loudly.
    archiveSha256: 'e93fc531134eb1beb4efa3c74990a24e48456098a31c03b60d5ddf17f223cf98',
    binarySha256: '64b1dfaed6fa758295233fd0bec8b32cf2115f29773adbf38e0f026c3c7986f2',
    archiveMember: /sing-box\.exe$/,
    outName: 'sing-box.exe',
  },
  wintun: {
    version: '0.14.1',
    url: 'https://www.wintun.net/builds/wintun-0.14.1.zip',
    archive: 'zip',
    archiveSha256: '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51',
    binarySha256: 'e5da8447dc2c320edc0fc52fa01885c103de8c118481f683643cacc3220dafce',
    archiveMember: /wintun\/bin\/amd64\/wintun\.dll$/,
    outName: 'wintun.dll',
  },
}

// Geo databases. Two parallel formats:
//   - Mihomo / Clash:    .dat (MetaCubeX/meta-rules-dat, Loyalsoldier-compatible)
//   - Sing-box ≥ 1.8:    .db  (SagerNet/sing-geoip + sing-geosite)
// Both engines need their own files — kept separate by filename.
// Direct raw downloads, no archive extraction.
const GEO_DATABASES = {
  // mihomo
  'mihomo-geoip': {
    label: 'geoip.dat (mihomo)',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat',
    archive: 'raw',
    outName: 'geoip.dat',
    dir: RULES_DIR,
  },
  'mihomo-geosite': {
    label: 'geosite.dat (mihomo)',
    url: 'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
    archive: 'raw',
    outName: 'geosite.dat',
    dir: RULES_DIR,
  },
  // sing-box
  'singbox-geoip': {
    label: 'geoip.db (sing-box)',
    url: 'https://github.com/SagerNet/sing-geoip/releases/latest/download/geoip.db',
    archive: 'raw',
    outName: 'geoip.db',
    dir: RULES_DIR,
  },
  'singbox-geosite': {
    label: 'geosite.db (sing-box)',
    url: 'https://github.com/SagerNet/sing-geosite/releases/latest/download/geosite.db',
    archive: 'raw',
    outName: 'geosite.db',
    dir: RULES_DIR,
  },
  // RuNet Freedom — Russia-specific blocked sites geosite
  // Categories: youtube, discord, ru-blocked, antifilter, refilter, etc.
  // Compatible with mihomo's GEOSITE rule type.
  'runetfreedom-geosite': {
    label: 'geosite-ru-only.dat (RuNet Freedom)',
    url: 'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/geosite-ru-only.dat',
    archive: 'raw',
    outName: 'geosite-runetfreedom.dat',
    dir: RULES_DIR,
  },
  // RoscomVPN — curated RU/BY geosite & geoip from hydraponique.
  // Smaller, dedicated categories: category-ru, whitelist (kazenniye RU),
  // win-spy, twitch-ads, faceit, escapefromtarkov. Used by the
  // "RoscomVPN Default" routing scenario.
  'roscomvpn-geosite': {
    label: 'geosite.dat (RoscomVPN)',
    url: 'https://github.com/hydraponique/roscomvpn-geosite/releases/latest/download/geosite.dat',
    archive: 'raw',
    outName: 'geosite-roscomvpn.dat',
    dir: RULES_DIR,
  },
  'roscomvpn-geoip': {
    label: 'geoip.dat (RoscomVPN)',
    url: 'https://github.com/hydraponique/roscomvpn-geoip/releases/latest/download/geoip.dat',
    archive: 'raw',
    outName: 'geoip-roscomvpn.dat',
    dir: RULES_DIR,
  },
}

// Auto-update URLs — these are referenced at runtime by GeoUpdaterService
// (not part of build-time download). Listed here for documentation.
export const GEO_AUTO_UPDATE_SOURCES = {
  'runetfreedom-geosite':
    'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/geosite-ru-only.dat',
  'runetfreedom-youtube':
    'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/youtube.txt',
  'runetfreedom-discord':
    'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/discord.txt',
  'runetfreedom-ru-blocked':
    'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/ru-blocked.txt',
  'runetfreedom-antifilter':
    'https://github.com/runetfreedom/russia-blocked-geosite/releases/latest/download/antifilter-download.txt',
  'meta-rules-geoip':
    'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geoip.dat',
  'meta-rules-geosite':
    'https://github.com/MetaCubeX/meta-rules-dat/releases/download/latest/geosite.dat',
  'roscomvpn-geosite':
    'https://github.com/hydraponique/roscomvpn-geosite/releases/latest/download/geosite.dat',
  'roscomvpn-geoip':
    'https://github.com/hydraponique/roscomvpn-geoip/releases/latest/download/geoip.dat',
}

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const force = args.includes('--force')
const onlyEngineArg = args.find((a) => a.startsWith('--engine='))
const onlyEngine = onlyEngineArg ? onlyEngineArg.slice('--engine='.length) : null

// ─── Helpers ──────────────────────────────────────────────────────────────────

function log(...parts) {
  console.log('[download-binaries]', ...parts)
}

function fail(...parts) {
  console.error('[download-binaries] ERROR:', ...parts)
}

function sha256File(path) {
  const hash = createHash('sha256')
  hash.update(readFileSync(path))
  return hash.digest('hex')
}

function bytesHuman(n) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

function downloadTo(url, destPath, redirectBudget = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'slave-vpn-download/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        if (redirectBudget <= 0) {
          reject(new Error(`Too many redirects: ${url}`))
          return
        }
        downloadTo(res.headers.location, destPath, redirectBudget - 1).then(resolve, reject)
        return
      }
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode} for ${url}`))
        return
      }
      const total = Number(res.headers['content-length'] || 0)
      const out = createWriteStream(destPath)
      let downloaded = 0
      let lastPctLogged = -1
      res.on('data', (chunk) => {
        downloaded += chunk.length
        if (total > 0) {
          const pct = Math.floor((downloaded / total) * 100)
          if (pct >= lastPctLogged + 10) {
            log(`  ${pct}% — ${bytesHuman(downloaded)} / ${bytesHuman(total)}`)
            lastPctLogged = pct
          }
        }
      })
      res.pipe(out)
      out.on('finish', () => {
        out.close(() => resolve(downloaded))
      })
      out.on('error', reject)
    })
    req.on('error', reject)
    req.setTimeout(60_000, () => {
      req.destroy(new Error(`Timeout downloading ${url}`))
    })
  })
}

function extractZipMember(zipPath, memberRegex, destPath) {
  // Prefer unzip on Unix. Windows ships bsdtar, which can also read zip files.
  // Keeping both paths avoids a JS zip dependency and works on GitHub runners.
  const unzipProbe = spawnSync('unzip', ['-l', zipPath], { encoding: 'utf8' })
  const useUnzip = unzipProbe.status === 0
  const tarProbe = useUnzip ? null : spawnSync('tar', ['-tf', zipPath], { encoding: 'utf8' })
  if (!useUnzip && tarProbe?.status !== 0) {
    throw new Error(`Neither unzip nor tar can read ${zipPath}`)
  }

  const lines = (useUnzip ? unzipProbe.stdout : tarProbe.stdout).split('\n')
  let match = null
  for (const line of lines) {
    const candidate = useUnzip ? line.trim().split(/\s+/).at(-1) : line.trim()
    if (candidate && memberRegex.test(candidate)) {
      match = candidate
      break
    }
  }
  if (!match) {
    throw new Error(`No archive member matched ${memberRegex} in ${zipPath}`)
  }

  const stageDir = join(tmpdir(), `slave-extract-${Date.now()}`)
  mkdirSync(stageDir, { recursive: true })
  const extract = useUnzip
    ? spawnSync('unzip', ['-j', '-o', zipPath, match, '-d', stageDir], { encoding: 'utf8' })
    : spawnSync('tar', ['-xf', zipPath, '-C', stageDir, match], { encoding: 'utf8' })
  if (extract.status !== 0) {
    rmSync(stageDir, { recursive: true, force: true })
    throw new Error(`Archive extraction failed: ${extract.stderr || extract.stdout}`)
  }

  const extractedPath = useUnzip
    ? join(stageDir, match.split('/').pop())
    : join(stageDir, ...match.split('/'))
  if (!existsSync(extractedPath)) {
    rmSync(stageDir, { recursive: true, force: true })
    throw new Error(`Extraction succeeded but file not found at ${extractedPath}`)
  }
  // copyFile + unlink (rename fails cross-device, e.g. C: tmpdir → E: project root)
  copyFileSync(extractedPath, destPath)
  unlinkSync(extractedPath)
  rmSync(stageDir, { recursive: true, force: true })
}

async function processEngine(name, spec) {
  const outDir = spec.dir ?? BIN_DIR
  const outPath = join(outDir, spec.outName)
  if (existsSync(outPath) && !force) {
    const size = statSync(outPath).size
    const actualSha256 = sha256File(outPath)
    if (!spec.binarySha256 || actualSha256 === spec.binarySha256) {
      const integrity = spec.binarySha256 ? 'sha256 verified' : 'checksum not pinned'
      log(`✓ ${name} — already present (${bytesHuman(size)}, ${integrity})`)
      return { name, status: 'skipped', sha: actualSha256 }
    }
    // The upstream zip does NOT contain the in-repo patches (patches/mihomo/*.patch).
    // If the installed binary carries them (it is a local/CI -slave build),
    // silently replacing it with the stock binary would give dev runs a core
    // without mldsa65/hybrid support while everything looks fine. Refuse and
    // point at the build script; --force-stock-mihomo opts in.
    if (name === 'mihomo' && !args.includes('--force-stock-mihomo')) {
      const bytes = readFileSync(outPath)
      if (bytes.includes(Buffer.from('mldsa65')) || bytes.includes(Buffer.from('-slave.'))) {
        log(`! ${name} — installed binary is the PATCHED local build (does not match upstream ${spec.version}); keeping it`)
        log(`    to overwrite with the stock upstream binary run with --force-stock-mihomo`)
        log(`    to rebuild the patched core run scripts/build-mihomo-windows.ps1`)
        return { name, status: 'skipped-patched', sha: actualSha256 }
      }
    }
    log(`! ${name} — installed binary checksum does not match ${spec.version}; re-downloading`)
  }

  log(`▼ ${name}${spec.version ? ` ${spec.version}` : ''}`)
  log(`  ${spec.url}`)

  mkdirSync(outDir, { recursive: true })

  // Raw downloads (geo databases) go directly to outPath, no archive
  if (spec.archive === 'raw') {
    const tmpFile = join(tmpdir(), `slave-${name}-${Date.now()}.tmp`)
    try {
      const bytes = await downloadTo(spec.url, tmpFile)
      copyFileSync(tmpFile, outPath)
      unlinkSync(tmpFile)
      const sha = sha256File(outPath)
      log(`  downloaded ${bytesHuman(bytes)}`)
      log(`  → ${outPath}`)
      log(`  sha256: ${sha}`)
      return { name, status: 'ok', sha }
    } catch (err) {
      fail(`${name} failed: ${err.message}`)
      if (existsSync(tmpFile)) rmSync(tmpFile, { force: true })
      return { name, status: 'failed', error: err.message }
    }
  }

  // Archived downloads (engines) — extract one member
  const tmpArchive = join(tmpdir(), `slave-${name}-${Date.now()}.${spec.archive}`)
  const tmpBinary = join(tmpdir(), `slave-${name}-${Date.now()}.bin`)
  try {
    const bytes = await downloadTo(spec.url, tmpArchive)
    log(`  downloaded ${bytesHuman(bytes)}`)
    const archiveSha256 = sha256File(tmpArchive)
    if (spec.archiveSha256 && archiveSha256 !== spec.archiveSha256) {
      throw new Error(
        `Archive SHA256 mismatch: expected ${spec.archiveSha256}, got ${archiveSha256}`
      )
    }
    log(`  archive sha256: ${archiveSha256}${spec.archiveSha256 ? ' (verified)' : ''}`)

    extractZipMember(tmpArchive, spec.archiveMember, tmpBinary)
    const sha = sha256File(tmpBinary)
    if (spec.binarySha256 && sha !== spec.binarySha256) {
      throw new Error(`Binary SHA256 mismatch: expected ${spec.binarySha256}, got ${sha}`)
    }

    // Replace the installed binary only after every available integrity check
    // passes, preserving the previous working engine on download/extract errors.
    copyFileSync(tmpBinary, outPath)
    log(`  → ${outPath}`)
    log(`  binary sha256: ${sha}${spec.binarySha256 ? ' (verified)' : ''}`)
    return { name, status: 'ok', sha }
  } catch (err) {
    fail(`${name} failed: ${err.message}`)
    return { name, status: 'failed', error: err.message }
  } finally {
    if (existsSync(tmpArchive)) rmSync(tmpArchive, { force: true })
    if (existsSync(tmpBinary)) rmSync(tmpBinary, { force: true })
  }
}

async function main() {
  log('Bin dir:', BIN_DIR)
  log('Rules dir:', RULES_DIR)
  if (force) log('Mode: --force (re-downloading existing)')

  const allTargets = { ...ENGINES, ...GEO_DATABASES }

  const skipGeo = args.includes('--no-geo')
  const onlyGeo = args.includes('--geo-only')

  const targets = onlyEngine
    ? { [onlyEngine]: allTargets[onlyEngine] }
    : onlyGeo
      ? GEO_DATABASES
      : skipGeo
        ? ENGINES
        : allTargets

  for (const k of Object.keys(targets)) {
    if (!targets[k]) {
      fail(`Unknown target: ${k}. Available: ${Object.keys(allTargets).join(', ')}`)
      process.exit(2)
    }
  }

  const results = []
  for (const [name, spec] of Object.entries(targets)) {
    // eslint-disable-next-line no-await-in-loop
    const r = await processEngine(name, spec)
    results.push(r)
  }

  log('Summary:')
  for (const r of results) {
    log(`  ${r.name}: ${r.status}${r.error ? ` (${r.error})` : ''}`)
  }

  const failures = results.filter((r) => r.status === 'failed')
  if (failures.length > 0) {
    fail(`${failures.length} target(s) failed`)
    process.exit(1)
  }
}

main().catch((err) => {
  fail(err.stack || err.message || String(err))
  process.exit(1)
})
