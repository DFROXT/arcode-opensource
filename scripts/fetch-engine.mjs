#!/usr/bin/env node
// Resolve an OpenCode CLI engine binary into a staged Arcode tree (Linux or Windows).
//
// The Electron shell spawns `<app>/resources/opencode-cli` (Linux) or
// `opencode-cli.exe` (Windows) and crashes with ENOENT when the file is absent.
// This script makes that file exist, from the first source that answers:
//
//   1. --from <file>                        explicit binary
//   2. vendor/<engine-name>-<platform>-<arch> hand-placed binary
//   3. vendor/<engine-name>                hand-placed binary, any name
//   4. npm  opencode-<platform>-<arch>      registry package, official build
//   5. github sst/opencode release asset    fallback when npm is unreachable
//
// Writes, next to the binary: <engine-name>.version (version string the shell
// reads) and <engine-name>.hash (sha256, used by verify.ps1 / verify-linux.sh).
//
// Usage:
//   node scripts/fetch-engine.mjs --target build/linux/arcode/desktop-pkg/resources
//   node scripts/fetch-engine.mjs --target app/desktop-pkg/resources --platform win32 --arch x64
//   node scripts/fetch-engine.mjs --target <dir> --arch arm64
//   node scripts/fetch-engine.mjs --target <dir> --from /usr/local/bin/opencode
//   node scripts/fetch-engine.mjs --target <dir> --source npm --version 1.19.6
//   node scripts/fetch-engine.mjs --target <dir> --cache /path/to/cache
//   node scripts/fetch-engine.mjs --target <dir> --check     # exit 1 if absent
//   node scripts/fetch-engine.mjs --target <dir> --dry-run
//
// Resolved binaries are cached per version (default vendor/engine-cache, or
// ARCODE_ENGINE_CACHE). A cached binary for the exact upstream version is
// reused without downloading the archive again; --no-cache or the cache
// miss path re-fetches. --force still re-downloads and refreshes the entry.
//
// Exit codes: 0 resolved (or already present), 1 not resolved, 2 usage error.

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASE_NAME = 'opencode-cli'
const REGISTRY = process.env.ARCODE_NPM_REGISTRY || 'https://registry.npmjs.org'
const GITHUB_API = (process.env.ARCODE_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '')
const GITHUB_REPO = process.env.ARCODE_GITHUB_REPO || 'sst/opencode'
const GITHUB_LATEST = `${GITHUB_API}/repos/${GITHUB_REPO}/releases/latest`

// Linux and Windows releases are verified with the official OpenCode v2.7.0 API.
// Keep the default pinned here; build-linux.sh, build.ps1 and package.json use it.
export const DEFAULT_LINUX_ENGINE_VERSION = '2.7.0'
export const DEFAULT_ENGINE_VERSION = '2.7.0'

export function githubReleaseEndpoint(version) {
  const tag = String(version ?? '').trim().replace(/^v/i, '')
  return tag
    ? `${GITHUB_API}/repos/${GITHUB_REPO}/releases/tags/v${encodeURIComponent(tag)}`
    : GITHUB_LATEST
}

function githubApiHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers = {
    'user-agent': 'arcode-opensource/fetch-engine',
    accept: 'application/vnd.github+json',
  }
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

function usage(code = 2) {
  const text = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')
  const lines = []
  for (const line of text.split('\n').slice(1)) {
    if (!line.startsWith('//')) break
    lines.push(line.replace(/^\/\/ ?/, ''))
  }
  console.error(lines.join('\n').trim())
  process.exit(code)
}

function parseArgs(argv) {
  const opts = {
    target: '',
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    from: '',
    source: 'auto',
    version: '',
    variant: '',
    check: false,
    dryRun: false,
    json: false,
    force: false,
    cache: '',
    noCache: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        console.error(`fetch-engine: ${arg} needs a value`)
        process.exit(2)
      }
      i += 1
      return value
    }
    switch (arg) {
      case '--target': opts.target = next(); break
      case '--platform': opts.platform = next(); break
      case '--arch': opts.arch = next(); break
      case '--from': opts.from = next(); break
      case '--source': opts.source = next(); break
      case '--version': opts.version = next(); break
      case '--variant': opts.variant = next(); break
      case '--check': opts.check = true; break
      case '--dry-run': opts.dryRun = true; break
      case '--json': opts.json = true; break
      case '--force': opts.force = true; break
      case '--cache': opts.cache = next(); break
      case '--no-cache': opts.noCache = true; break
      case '-h':
      case '--help': usage(0); break
      default:
        console.error(`fetch-engine: unknown argument: ${arg}`)
        process.exit(2)
    }
  }
  if (!opts.target) {
    console.error('fetch-engine: --target is required')
    process.exit(2)
  }
  if (!['x64', 'arm64'].includes(opts.arch)) {
    console.error('fetch-engine: --arch must be x64 or arm64')
    process.exit(2)
  }
  if (!['linux', 'win32'].includes(opts.platform)) {
    console.error('fetch-engine: --platform must be linux or win32')
    process.exit(2)
  }
  if (!['auto', 'vendor', 'npm', 'github'].includes(opts.source)) {
    console.error('fetch-engine: --source must be auto, vendor, npm or github')
    process.exit(2)
  }
  return opts
}

function log(...args) {
  if (!opts.json) console.log(...args)
}

function isMusl() {
  if (opts.variant) return opts.variant === 'musl'
  try {
    if (fs.existsSync('/etc/alpine-release')) return true
  } catch {}
  const ldd = spawnSync('ldd', ['--version'], { encoding: 'utf8' })
  const text = `${ldd.stdout || ''}${ldd.stderr || ''}`
  return /musl/i.test(text)
}

function ENGINE_NAME() {
  return opts.platform === 'win32' ? `${BASE_NAME}.exe` : BASE_NAME
}

function npmTag() {
  // npm publishes per-platform packages: opencode-linux-x64, -win32-x64, -musl...
  let tag = `opencode-${opts.platform}-${opts.arch}`
  if (opts.platform === 'linux' && isMusl()) tag += '-musl'
  if (opts.variant === 'baseline') tag += '-baseline'
  return tag
}

function githubAssetName() {
  const arch = opts.arch === 'arm64' ? 'arm64' : 'x64'
  return opts.platform === 'win32'
    ? `opencode-windows-${arch}.zip`
    : `opencode-linux-${arch}.tar.gz`
}

function extractBinary(archive, workDir, wanted) {
  if (opts.platform === 'win32') {
    return extractWindowsZip(archive, workDir)
  }
  return extractTarBinary(archive, workDir, wanted)
}

async function sha256(file) {
  return hashFile(file, 'sha256', 'hex')
}

async function hashFile(file, algorithm, encoding) {
  const hash = crypto.createHash(algorithm)
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolve)
  })
  return hash.digest(encoding)
}

function cacheDir() {
  return opts.cache || process.env.ARCODE_ENGINE_CACHE || path.join(repo, 'vendor', 'engine-cache')
}

function cacheEntry(key) {
  const musl = opts.platform === 'linux' && isMusl() ? '-musl' : ''
  const tag = `${BASE_NAME}-${key}-${opts.platform}-${opts.arch}${musl}`
  return path.join(cacheDir(), tag)
}

// A cache entry is only trusted when the recorded sha256 still matches the
// bytes on disk. A missing or corrupt entry falls through to a fresh fetch.
async function readCache(key) {
  if (opts.noCache || opts.force) return null
  const file = cacheEntry(key)
  try {
    const meta = JSON.parse(await fsp.readFile(`${file}.json`, 'utf8'))
    if (!meta?.sha256) return null
    const actual = await sha256(file)
    if (actual !== meta.sha256) {
      log(`  cache:  corrupt entry for ${key}, refetching`)
      return null
    }
    return { ...meta, file }
  } catch {
    return null
  }
}

async function writeCache(key, binary, meta) {
  if (opts.noCache) return null
  const file = cacheEntry(key)
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.part`
    await fsp.copyFile(binary, tmp)
    await fsp.rename(tmp, file)
    const digest = await sha256(file)
    await fsp.writeFile(
      `${file}.json`,
      `${JSON.stringify({ ...meta, arch: opts.arch, sha256: digest }, null, 2)}\n`,
      'utf8',
    )
    return digest
  } catch (err) {
    log(`  cache:  write failed (${err.message}); continuing`)
    return null
  }
}

async function verifyDist(file, dist, label) {
  // npm exposes dist.integrity (SRI, usually sha512) and dist.shasum (sha1).
  if (dist.integrity && typeof dist.integrity === 'string') {
    const [algorithm, expected] = dist.integrity.split('-')
    const normalised = algorithm === 'sha512' ? 'sha512' : algorithm === 'sha256' ? 'sha256' : 'sha1'
    const actual = await hashFile(file, normalised, 'base64')
    if (actual !== expected) {
      throw new Error(`${label}: integrity mismatch (${normalised})`)
    }
    return
  }
  if (dist.shasum) {
    const actual = await hashFile(file, 'sha1', 'hex')
    if (actual !== dist.shasum) {
      throw new Error(`${label}: shasum mismatch (sha1)`)
    }
  }
}

async function download(url, dest, label) {
  const res = await fetch(url, {
    headers: { 'user-agent': 'arcode-opensource/fetch-engine' },
    redirect: 'follow',
  })
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} for ${url}`)
  const total = Number(res.headers.get('content-length') || 0)
  await fsp.mkdir(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  const handle = await fsp.open(tmp, 'w')
  try {
    if (!res.body) {
      await handle.writeFile(Buffer.from(await res.arrayBuffer()))
    } else {
      let seen = 0
      let lastPrint = 0
      for await (const chunk of res.body) {
        await handle.write(chunk)
        seen += chunk.length
        if (!opts.json && total && Date.now() - lastPrint > 1500) {
          lastPrint = Date.now()
          const pct = ((seen / total) * 100).toFixed(0)
          process.stdout.write(`  ${label}: ${pct}% (${(seen / 1048576).toFixed(1)} MB)\r`)
        }
      }
      if (!opts.json) process.stdout.write('\r\x1b[K')
    }
  } finally {
    await handle.close()
  }
  await fsp.rename(tmp, dest)
  return dest
}

function extractTarBinary(archive, workDir, wanted) {
  // npm tarballs and release tarballs are both gzipped tar. Extract the whole
  // archive: the binaries are large but the temp dir is discarded afterwards.
  const res = spawnSync('tar', ['-xzf', archive, '-C', workDir], { encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`tar failed on ${path.basename(archive)}: ${(res.stderr || '').trim()}`)
  }
  const found = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (wanted(entry.name)) found.push(full)
    }
  }
  walk(workDir)
  if (found.length === 0) throw new Error(`no binary matching ${wanted} inside ${path.basename(archive)}`)
  // Prefer the shortest path: package/bin/opencode beats a nested copy.
  found.sort((a, b) => a.length - b.length)
  return found[0]
}

function extractWindowsZip(archive, workDir) {
  // bsdtar (tar.exe on Windows) handles zip; on other hosts PowerShell's
  // Expand-Archive or python's zipfile handles it. Try in order.
  const commands = process.platform === 'win32'
    ? [['tar.exe', ['-xf', archive, '-C', workDir]], ['powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${workDir}' -Force`]]]
    : [['python3', ['-c', 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])', archive, workDir]],
       ['unzip', ['-o', archive, '-d', workDir]]]
  let last = ''
  for (const [cmd, args] of commands) {
    const res = spawnSync(cmd, args, { encoding: 'utf8' })
    if (res.status === 0) {
      const found = []
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) walk(full)
          else if (/^opencode(\.exe)?$/i.test(entry.name)) found.push(full)
        }
      }
      walk(workDir)
      if (found.length === 0) throw new Error(`no opencode.exe inside ${path.basename(archive)}`)
      found.sort((a, b) => a.length - b.length)
      return found[0]
    }
    last = `${cmd}: ${(res.stderr || res.stdout || '').trim()}`
  }
  throw new Error(`unzip failed on ${path.basename(archive)}: ${last}`)
}

function vendorCandidates() {
  const name = ENGINE_NAME()
  return [
    path.join(repo, 'vendor', `${BASE_NAME}-${opts.platform}-${opts.arch}${opts.platform === 'win32' ? '.exe' : ''}`),
    path.join(repo, 'vendor', `${BASE_NAME}-${opts.arch}${opts.platform === 'win32' ? '.exe' : ''}`),
    path.join(repo, 'vendor', name),
    path.join(repo, opts.platform === 'win32' ? 'app' : 'build/linux/arcode', 'desktop-pkg', 'resources', name),
  ]
}

async function resolveVendor() {
  for (const candidate of vendorCandidates()) {
    if (fs.existsSync(candidate)) {
      return { binary: candidate, version: await readVersionHint(), origin: `vendor:${path.relative(repo, candidate)}` }
    }
  }
  return null
}

async function readVersionHint() {
  const hints = [
    path.join(repo, 'vendor', 'opencode-cli.version'),
    path.join(repo, 'app', 'desktop-pkg', 'resources', 'opencode-cli.version'),
  ]
  for (const hint of hints) {
    try {
      const value = (await fsp.readFile(hint, 'utf8')).trim()
      if (value) return value
    } catch {}
  }
  return '0.0.0-local'
}

function readBinaryVersion(binary) {
  // An explicit --from binary may not match whatever version hint happens to
  // live in the repo. Ask the binary itself; fall back to the hint when it
  // cannot run on this host.
  try {
    const out = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 15000 })
    if (out.status === 0) {
      const first = String(out.stdout || '').split(/\r?\n/)[0].trim()
      const match = /^opencode\s+v?(\S+)/i.exec(first) || /^v?(\d+\.\d+\.\d+\S*)$/.exec(first)
      if (match) return match[1]
    }
  } catch {}
  return null
}

async function resolveNpm() {
  const tag = npmTag()
  const pinned = String(opts.version || '').trim()
  if (pinned) {
    const cached = await readCache(`npm-${tag}-${pinned}`)
    if (cached) {
      log(`  npm: ${tag}`)
      log(`  cache:  hit ${path.relative(repo, cached.file)}`)
      return { binary: cached.file, version: pinned, origin: `cache:npm:${tag}@${pinned}` }
    }
  }
  log(`  npm: ${tag}`)
  const metaRes = await fetch(`${REGISTRY}/${tag}`, {
    headers: { 'user-agent': 'arcode-opensource/fetch-engine', accept: 'application/json' },
  })
  if (!metaRes.ok) throw new Error(`npm: HTTP ${metaRes.status} for ${tag}`)
  const meta = await metaRes.json()
  const version = pinned || meta['dist-tags']?.latest
  if (!version) throw new Error(`npm: no dist-tags.latest for ${tag}`)

  const key = `npm-${tag}-${version}`
  const cached = await readCache(key)
  if (cached) {
    log(`  cache:  hit ${path.relative(repo, cached.file)}`)
    return { binary: cached.file, version, origin: `cache:npm:${tag}@${version}` }
  }

  const entry = meta.versions?.[version]
  if (!entry?.dist?.tarball) throw new Error(`npm: no tarball for ${tag}@${version}`)

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-engine-'))
  try {
    const archive = path.join(work, `${tag}.tgz`)
    log(`  npm: ${tag}@${version}`)
    await download(entry.dist.tarball, archive, tag)
    await verifyDist(archive, entry.dist, `npm:${tag}@${version}`)
    const wanted = opts.platform === 'win32'
      ? (name) => /^opencode(\.exe)?$/i.test(name)
      : (name) => name === 'opencode' || name === ENGINE_NAME()
    const binary = extractBinary(archive, work, wanted)
    const copy = path.join(work, ENGINE_NAME())
    await fsp.copyFile(binary, copy)
    await writeCache(key, copy, { version, origin: `npm:${tag}@${version}` })
    // main() installs from here, then removes `work`.
    return { binary: copy, version, origin: `npm:${tag}@${version}`, cleanup: work }
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true })
    throw err
  }
}

async function resolveGithub() {
  const version = String(opts.version ?? '').trim().replace(/^v/i, '')
  // A pinned version already on disk needs no network at all.
  if (version) {
    const pinnedCached = await readCache(`github-v${version}`)
    if (pinnedCached) {
      log(`  github: sst/opencode ${pinnedCached.tag || `v${version}`}`)
      log(`  cache:  hit ${path.relative(repo, pinnedCached.file)}`)
      return { binary: pinnedCached.file, version, origin: `cache:github:v${version}`, githubTag: pinnedCached.tag || `v${version}`, fromCache: true }
    }
  }
  log(`  github: sst/opencode ${version ? `v${version}` : 'latest release'}`)

  const res = await fetch(githubReleaseEndpoint(version), {
    headers: githubApiHeaders(),
  })
  if (!res.ok) throw new Error(`github: HTTP ${res.status}`)
  const release = await res.json()
  const tagName = String(release.tag_name || '').replace(/^v/, '')
  const releaseVersion = tagName || version || '0.0.0-github'
  const key = `github-v${releaseVersion}`

  // Cache key follows the upstream tag: a newer release misses and downloads,
  // the same release is reused without touching the archive asset.
  const cached = await readCache(key)
  if (cached) {
    log(`  github: sst/opencode ${release.tag_name}`)
    log(`  cache:  hit ${path.relative(repo, cached.file)}`)
    return { binary: cached.file, version: cached.version || releaseVersion, origin: `cache:github:v${releaseVersion}`, githubTag: release.tag_name, fromCache: true }
  }

  const wanted = githubAssetName()
  const asset = (release.assets || []).find((a) => a.name === wanted)
  if (!asset) throw new Error(`github: no asset named ${wanted} in ${release.tag_name}`)

  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'arcode-engine-'))
  try {
    const archive = path.join(work, wanted)
    await download(asset.browser_download_url, archive, wanted)
    const binary = extractBinary(archive, work, opts.platform === 'win32'
      ? (name) => /^opencode(\.exe)?$/i.test(name)
      : (name) => name === 'opencode' || name === ENGINE_NAME())
    const copy = path.join(work, ENGINE_NAME())
    await fsp.copyFile(binary, copy)
    await writeCache(key, copy, { version: releaseVersion, tag: release.tag_name, origin: `github:${release.tag_name}` })
    return {
      binary: copy,
      version: releaseVersion,
      origin: `github:${release.tag_name}`,
      githubTag: release.tag_name,
      cleanup: work,
    }
  } catch (err) {
    fs.rmSync(work, { recursive: true, force: true })
    throw err
  }
}

async function install(resolved) {
  const target = path.join(opts.target, ENGINE_NAME())
  if (opts.dryRun) {
    log(`  would install ${resolved.origin} -> ${target}`)
    return { target, version: resolved.version, origin: resolved.origin }
  }
  await fsp.mkdir(opts.target, { recursive: true })
  await fsp.copyFile(resolved.binary, target)
  if (opts.platform !== 'win32') await fsp.chmod(target, 0o755)

  const hash = await sha256(target)
  await fsp.writeFile(path.join(opts.target, `${ENGINE_NAME()}.hash`), `${hash}\n`, 'utf8')
  await fsp.writeFile(path.join(opts.target, `${ENGINE_NAME()}.version`), `${resolved.version}\n`, 'utf8')

  // A stale cross-platform artifact next to the engine confuses the shell's probe.
 

  return { target, version: resolved.version, origin: resolved.origin, sha256: hash }
}

let opts = null

async function main() {
  opts = parseArgs(process.argv.slice(2))
  const existing = path.join(opts.target, ENGINE_NAME())
  if (fs.existsSync(existing) && !opts.force && !opts.from) {
    const version = await readInstalledVersion()
    if (opts.check) {
      report({ ok: true, target: existing, version, origin: 'existing' })
      return 0
    }
    log(`Engine already staged: ${existing} (${version})`)
    log('  pass --force to replace it')
    report({ ok: true, target: existing, version, origin: 'existing' })
    return 0
  }

  if (opts.check) {
    report({ ok: false, target: existing, reason: 'not staged' })
    return 1
  }

  log(`Resolving ${opts.platform === 'win32' ? 'Windows' : 'Linux'} engine binary`)

  let resolved = null
  const errors = []

  if (opts.from) {
    if (!fs.existsSync(opts.from)) {
      console.error(`fetch-engine: --from path does not exist: ${opts.from}`)
      return 1
    }
    resolved = {
      binary: opts.from,
      version: readBinaryVersion(opts.from) || await readVersionHint(),
      origin: `file:${opts.from}`,
    }
  }

  if (!resolved && (opts.source === 'auto' || opts.source === 'vendor')) {
    resolved = await resolveVendor().catch((err) => {
      errors.push(err.message)
      return null
    })
  }

  if (!resolved && (opts.source === 'auto' || opts.source === 'npm')) {
    try {
      resolved = await resolveNpm()
    } catch (err) {
      errors.push(err.message)
    }
  }

  if (!resolved && (opts.source === 'auto' || opts.source === 'github')) {
    try {
      resolved = await resolveGithub()
    } catch (err) {
      errors.push(err.message)
    }
  }

  if (!resolved) {
    console.error('fetch-engine: no engine binary found.')
    for (const message of errors) console.error(`  ${message}`)
    console.error('')
    console.error(`Place a ${opts.platform === 'win32' ? 'Windows' : 'Linux'} build of the engine at one of:`)
    for (const candidate of vendorCandidates().slice(0, 3)) {
      console.error(`  ${path.relative(repo, candidate)}`)
    }
    console.error('or run with network access so the npm source can be used.')
    report({ ok: false, target: existing, errors })
    return 1
  }

  const result = await install(resolved)
  if (resolved.cleanup) fs.rmSync(resolved.cleanup, { recursive: true, force: true })

  log(`  source:  ${result.origin}`)
  log(`  version: ${result.version}`)
  log(`  target:  ${result.target}`)
  if (result.sha256) log(`  sha256:  ${result.sha256.slice(0, 16)}...`)
  report({ ok: true, ...result })
  return 0
}

async function readInstalledVersion() {
  try {
    return (await fsp.readFile(path.join(opts.target, `${ENGINE_NAME()}.version`), 'utf8')).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function report(payload) {
  if (opts.json) console.log(JSON.stringify(payload, null, 2))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main())
}
