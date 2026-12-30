#!/usr/bin/env node
// Checks the engine default pin and versioned GitHub release resolution on Linux and Windows.
// Network is mocked on loopback; no external request is made.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DEFAULT_LINUX_ENGINE_VERSION, githubReleaseEndpoint } from './fetch-engine.mjs'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcode-fetch-engine-'))
const results = []
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
async function check(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail })
    console.log(`  [ok]   ${name}${detail ? ` (${detail})` : ''}`)
  } catch (err) {
    results.push({ name, ok: false, detail: err.message })
    console.log(`  [fail] ${name}: ${err.message}`)
  }
}

try {
  await check('pins Linux default to v2.7.0 and builds versioned release URLs', () => {
    assert(DEFAULT_LINUX_ENGINE_VERSION === '2.7.0', `default=${DEFAULT_LINUX_ENGINE_VERSION}`)
    assert(
      githubReleaseEndpoint('2.7.0') === 'https://api.github.com/repos/sst/opencode/releases/tags/v2.7.0',
      `endpoint=${githubReleaseEndpoint('2.7.0')}`,
    )
    assert(
      githubReleaseEndpoint('v2.7.0') === 'https://api.github.com/repos/sst/opencode/releases/tags/v2.7.0',
      'leading v not normalized',
    )
    assert(githubReleaseEndpoint('') === 'https://api.github.com/repos/sst/opencode/releases/latest', 'latest fallback wrong')
    return '2.7.0 + latest fallback'
  })

  const asset = path.join(root, 'opencode')
  fs.writeFileSync(asset, '#!/bin/sh\necho mock-engine\n', { mode: 0o755 })
  const archive = path.join(root, 'opencode-linux-x64.tar.gz')
  const tar = spawnSync('tar', ['-czf', archive, '-C', root, 'opencode'], { encoding: 'utf8' })
  assert(tar.status === 0, `tar fixture failed: ${tar.stderr}`)

  const requests = []
  let latestTag = 'v2.7.0'
  const server = http.createServer((req, res) => {
    requests.push(req.url)
    const base = `http://127.0.0.1:${server.address().port}`
    const assetMatch = /^\/asset\/v?([^/]+)\/opencode-linux-x64\.tar\.gz$/.exec(req.url || '')
    if (assetMatch) {
      res.writeHead(200, { 'content-type': 'application/gzip' })
      fs.createReadStream(archive).pipe(res)
      return
    }
    if (req.url === '/repos/sst/opencode/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        tag_name: latestTag,
        assets: [{ name: 'opencode-linux-x64.tar.gz', browser_download_url: `${base}/asset/${latestTag}/opencode-linux-x64.tar.gz` }],
      }))
      return
    }
    const tag = /\/releases\/tags\/v(\d[^/]*)$/.exec(req.url || '')
    if (tag) {
      const tagName = `v${tag[1]}`
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        tag_name: tagName,
        assets: [{ name: 'opencode-linux-x64.tar.gz', browser_download_url: `${base}/asset/${tagName}/opencode-linux-x64.tar.gz` }],
      }))
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const cacheDir = path.join(root, 'engine-cache')
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const run = (target, args, env = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, [
        path.join(repo, 'scripts', 'fetch-engine.mjs'),
        '--target', target, '--arch', 'x64', '--platform', 'linux', '--source', 'github', '--json', '--cache', cacheDir, ...args,
      ], {
        env: { ...process.env, ARCODE_GITHUB_API: base, ARCODE_GITHUB_REPO: 'sst/opencode', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000)
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('close', (status) => {
        clearTimeout(timer)
        let payload = null
        try { payload = JSON.parse(stdout) } catch {}
        resolve({ out: { status, stdout, stderr }, payload })
      })
    })

    await check('--version 2.7.0 requests the release tag and installs tagged asset', async () => {
      requests.length = 0
      const target = path.join(root, 'pinned')
      const { out, payload } = await run(target, ['--version', '2.7.0', '--force'])
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(requests.includes('/repos/sst/opencode/releases/tags/v2.7.0'), `requests=${requests.join(',')}`)
      assert(!requests.includes('/repos/sst/opencode/releases/latest'), 'pinned build hit latest')
      assert(requests.some((r) => r.startsWith('/asset/')), `asset not fetched: ${requests.join(',')}`)
      assert(payload?.ok === true && payload.origin === 'github:v2.7.0', `payload=${out.stdout}`)
      assert(payload.version === '2.7.0', `version=${payload.version}`)
      assert(fs.readFileSync(path.join(target, 'opencode-cli.version'), 'utf8').trim() === '2.7.0', 'version file wrong')
      assert(fs.readFileSync(path.join(target, 'opencode-cli'), 'utf8').includes('mock-engine'), 'binary not installed')
      assert(/^[a-f0-9]{64}$/.test(fs.readFileSync(path.join(target, 'opencode-cli.hash'), 'utf8').trim()), 'hash file wrong')
      return 'release tag + archive verified, cached'
    })

    await check('pinned version already cached installs without any network call', async () => {
      requests.length = 0
      const target = path.join(root, 'pinned-cached')
      // Dead API base: any network attempt would fail the run.
      const { out, payload } = await run(target, ['--version', '2.7.0'], { ARCODE_GITHUB_API: 'http://127.0.0.1:1' })
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(payload?.ok === true && payload.origin === 'cache:github:v2.7.0', `payload=${out.stdout}`)
      assert(requests.length === 0, `requests=${requests.join(',')}`)
      assert(fs.readFileSync(path.join(target, 'opencode-cli'), 'utf8').includes('mock-engine'), 'binary not installed')
      return 'served from cache'
    })

    await check('omitted version resolves latest, reusing the cache for the same upstream tag', async () => {
      requests.length = 0
      const target = path.join(root, 'latest')
      const { out, payload } = await run(target, [])
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(requests.includes('/repos/sst/opencode/releases/latest'), `requests=${requests.join(',')}`)
      assert(!requests.some((r) => r.startsWith('/asset/')), `asset refetched for same tag: ${requests.join(',')}`)
      assert(payload?.version === '2.7.0' && payload.origin === 'cache:github:v2.7.0', `payload=${out.stdout}`)
      return 'latest endpoint + cache hit'
    })

    await check('new upstream release misses the cache and downloads again', async () => {
      requests.length = 0
      latestTag = 'v2.6.8'
      const target = path.join(root, 'latest-newer')
      const { out, payload } = await run(target, [])
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(requests.some((r) => r === '/asset/v2.6.8/opencode-linux-x64.tar.gz'), `requests=${requests.join(',')}`)
      assert(payload?.version === '2.6.8' && payload.origin === 'github:v2.6.8', `payload=${out.stdout}`)
      assert(fs.existsSync(path.join(cacheDir, `opencode-cli-github-v2.6.8-linux-x64`)), 'new version not cached')
      assert(fs.existsSync(path.join(cacheDir, `opencode-cli-github-v2.7.0-linux-x64`)), 'old version evicted')
      return 'v2.6.8 fetched, v2.7.0 kept'
    })

    await check('corrupt cache entry is rejected and refetched', async () => {
      requests.length = 0
      const cached = path.join(cacheDir, 'opencode-cli-github-v2.7.0-linux-x64')
      fs.appendFileSync(cached, '\n# tampered\n')
      const target = path.join(root, 'pinned-recache')
      const { out, payload } = await run(target, ['--version', '2.7.0'])
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(requests.some((r) => r.startsWith('/asset/v2.7.0/')), `requests=${requests.join(',')}`)
      assert(payload?.origin === 'github:v2.7.0', `payload=${out.stdout}`)
      return 'sha256 mismatch detected'
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  await check('win32 platform resolves the zip asset and stages opencode-cli.exe', async () => {
    const zipPath = path.join(root, 'win-fixture.zip')
    let zip
    if (process.platform === 'win32') {
      const winSrc = path.join(root, 'opencode.exe')
      fs.copyFileSync(asset, winSrc)
      zip = spawnSync('tar.exe', ['-a', '-cf', zipPath, '-C', root, 'opencode.exe'], { encoding: 'utf8' })
    } else {
      zip = spawnSync('python3',
        ['-c', `import zipfile,sys; zipfile.ZipFile(sys.argv[1],'w').write(sys.argv[2],sys.argv[3])`, zipPath, asset, 'opencode.exe'],
        { encoding: 'utf8' })
    }
    assert(zip.status === 0, `zip fixture failed: ${zip.stderr}`)
    const winAsset = path.join(root, 'opencode-windows-x64.zip')
    fs.copyFileSync(zipPath, winAsset)
    const winServer = http.createServer((req, res) => {
      if (req.url === '/repos/sst/opencode/releases/tags/v2.7.0') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          tag_name: 'v2.7.0',
          assets: [{ name: 'opencode-windows-x64.zip', browser_download_url: `http://127.0.0.1:${winServer.address().port}/asset/v2.7.0/opencode-windows-x64.zip` }],
        }))
        return
      }
      if (req.url === '/asset/v2.7.0/opencode-windows-x64.zip') {
        res.writeHead(200, { 'content-type': 'application/zip' })
        fs.createReadStream(winAsset).pipe(res)
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise((resolve) => winServer.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${winServer.address().port}`
      const target = path.join(root, 'win32')
      const { out, payload } = await new Promise((resolve) => {
        const child = spawn(process.execPath, [
          path.join(repo, 'scripts', 'fetch-engine.mjs'),
          '--target', target, '--arch', 'x64', '--platform', 'win32', '--source', 'github',
          '--json', '--cache', cacheDir, '--version', '2.7.0', '--force',
        ], {
          env: { ...process.env, ARCODE_GITHUB_API: base, ARCODE_GITHUB_REPO: 'sst/opencode' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += chunk })
        child.stderr.on('data', (chunk) => { stderr += chunk })
        child.on('close', (status) => {
          let parsed = null
          try { parsed = JSON.parse(stdout) } catch {}
          resolve({ out: { status, stdout, stderr }, payload: parsed })
        })
      })
      assert(out.status === 0, `exit ${out.status}: ${out.stderr?.trim()}`)
      assert(payload?.ok === true && payload.version === '2.7.0', `payload=${out.stdout}`)
      assert(fs.readFileSync(path.join(target, 'opencode-cli.exe'), 'utf8').includes('mock-engine'), 'exe not installed')
      assert(fs.readFileSync(path.join(target, 'opencode-cli.exe.version'), 'utf8').trim() === '2.7.0', 'version file wrong')
      assert(/^[a-f0-9]{64}$/.test(fs.readFileSync(path.join(target, 'opencode-cli.exe.hash'), 'utf8').trim()), 'hash file wrong')
      return 'zip asset -> opencode-cli.exe + .version + .hash'
    } finally {
      await new Promise((resolve) => winServer.close(resolve))
    }
  })

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${failed.length ? 'FAIL' : 'PASS'}: ${results.length - failed.length}/${results.length} fetch-engine checks`)
  process.exitCode = failed.length ? 1 : 0
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
