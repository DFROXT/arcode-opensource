#!/usr/bin/env node
// Tests for the Electron-main Freebuff guard (src/desktop/out/main/arcode-freebuff-guard.js).
// 1. env disarm + explicit OLLBUFF_BASE_URL opt-in
// 2. profile healing of the auto-seeded BYOK connection
// 3. real freebuff.exe: guarded env does not seed BYOK; unguarded env does
// 4. src/app parity for the guard and main entry

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const guardPath = path.join(root, 'src', 'desktop', 'out', 'main', 'arcode-freebuff-guard.js')
const guard = await import(pathToFileURL(guardPath).href)
const { AUTO_BYOK_ID } = guard

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  [ok] ${name}`)
  } catch (error) {
    failed += 1
    console.log(`  [FAIL] ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}
function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'arcode-freebuff-guard-'))
try {
  const profiles = path.join(sandbox, 'profiles')
  const poisonedDir = path.join(profiles, 'acct-poisoned')
  const cleanDir = path.join(profiles, 'acct-clean')
  const danglingDir = path.join(profiles, 'acct-dangling')
  fs.mkdirSync(path.join(poisonedDir, 'byok'), { recursive: true })
  fs.mkdirSync(path.join(cleanDir, 'byok'), { recursive: true })
  fs.mkdirSync(danglingDir, { recursive: true })

  const userConnection = {
    id: '11111111-2222-4333-8444-555555555555',
    revision: 1,
    name: 'Mine',
    provider: 'openai-compatible',
    model: 'llama-3',
    baseUrl: 'https://example.test/v1',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    credentialRef: 'env:MY_KEY',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const autoConnection = {
    id: AUTO_BYOK_ID,
    revision: 1,
    name: 'oLLbuff local',
    provider: 'openai-compatible',
    model: 'gpt-4o-mini',
    baseUrl: 'https://tokenharbor.ai/v1',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    credentialRef: 'env:OPENAI_API_KEY',
    createdAt: '2026-12-30T02:23:47.649Z',
    updatedAt: '2026-12-30T02:23:47.649Z',
  }
  const poisonedSettings = {
    freebuffModel: 'fbc/deepseek-flash',
    freebuffModelDefaultMigration: 'glm-5.3-flash-2026-09-05',
    byokConnection: { id: AUTO_BYOK_ID, revision: 1, provider: 'openai-compatible', model: 'gpt-4o-mini' },
    freebuffModelKey: 'm-096e75164d',
  }
  fs.writeFileSync(path.join(poisonedDir, 'settings.json'), JSON.stringify(poisonedSettings, null, 2))
  fs.writeFileSync(path.join(poisonedDir, 'byok', 'connections.json'), JSON.stringify([autoConnection, userConnection], null, 2) + '\n')
  fs.writeFileSync(
    path.join(cleanDir, 'settings.json'),
    JSON.stringify(
      { freebuffModel: 'fbc/beam-free', byokConnection: { id: userConnection.id, revision: 1, provider: 'openai-compatible', model: userConnection.model } },
      null,
      2,
    ),
  )
  fs.writeFileSync(path.join(cleanDir, 'byok', 'connections.json'), JSON.stringify([userConnection], null, 2) + '\n')
  fs.writeFileSync(
    path.join(danglingDir, 'settings.json'),
    JSON.stringify(
      { byokConnection: { id: AUTO_BYOK_ID, revision: 1, provider: 'openai-compatible', model: 'gpt-4o-mini' }, freebuffModel: 'fbc/flint-v1.0' },
      null,
      2,
    ),
  )
  const cleanSettingsBefore = fs.readFileSync(path.join(cleanDir, 'settings.json'), 'utf8')
  const cleanConnectionsBefore = fs.readFileSync(path.join(cleanDir, 'byok', 'connections.json'), 'utf8')

  const env = { OPENAI_BASE_URL: 'https://tokenharbor.ai/v1', OPENAI_API_KEY: 'test-key' }
  const result = guard.applyFreebuffEnvGuard({ env, profilesRoot: profiles, log: null })

  check('guard disarms OLLBUFF_KEY_ENV when no explicit BYOK opt-in', () => {
    assert(env.OLLBUFF_KEY_ENV === '0', 'OLLBUFF_KEY_ENV was not set')
    assert(!/^[A-Za-z_][A-Za-z0-9_]*$/.test(env.OLLBUFF_KEY_ENV), 'disarm value must fail freebuff key-env validation')
    assert(result.disarmed === true, 'result.disarmed should be true')
  })

  check('guard leaves OPENAI_BASE_URL and OPENAI_API_KEY untouched', () => {
    assert(env.OPENAI_BASE_URL === 'https://tokenharbor.ai/v1', 'OPENAI_BASE_URL changed')
    assert(env.OPENAI_API_KEY === 'test-key', 'OPENAI_API_KEY changed')
  })

  check('poisoned profile loses auto-seeded byokConnection and keeps other settings', () => {
    const settings = readJson(path.join(poisonedDir, 'settings.json'))
    assert(!('byokConnection' in settings), 'byokConnection still present')
    assert(settings.freebuffModel === 'fbc/deepseek-flash', 'freebuffModel lost')
    assert(settings.freebuffModelDefaultMigration === 'glm-5.3-flash-2026-09-05', 'migration key lost')
    assert(settings.freebuffModelKey === 'm-096e75164d', 'freebuffModelKey lost')
  })

  check('poisoned profile keeps user-created BYOK connection and drops the auto entry', () => {
    const connections = readJson(path.join(poisonedDir, 'byok', 'connections.json'))
    assert(Array.isArray(connections), 'connections.json is not an array')
    assert(connections.length === 1 && connections[0].id === userConnection.id, 'unexpected connections content')
  })

  check('clean profile with user BYOK selection is untouched', () => {
    assert(fs.readFileSync(path.join(cleanDir, 'settings.json'), 'utf8') === cleanSettingsBefore, 'clean settings changed')
    assert(fs.readFileSync(path.join(cleanDir, 'byok', 'connections.json'), 'utf8') === cleanConnectionsBefore, 'clean connections changed')
  })

  check('dangling auto-seeded selection is removed', () => {
    const settings = readJson(path.join(danglingDir, 'settings.json'))
    assert(!('byokConnection' in settings), 'dangling byokConnection still present')
    assert(settings.freebuffModel === 'fbc/flint-v1.0', 'freebuffModel lost')
  })

  check('healed list reports poisoned and dangling profiles only', () => {
    const names = [...result.healed].sort().join(',')
    assert(names === 'acct-dangling,acct-poisoned', `unexpected healed list: ${names}`)
  })

  check('explicit OLLBUFF_BASE_URL opt-in is preserved', () => {
    const optIn = { OLLBUFF_BASE_URL: 'https://byok.example/v1', OPENAI_BASE_URL: 'https://tokenharbor.ai/v1' }
    const res = guard.applyFreebuffEnvGuard({ env: optIn, profilesRoot: profiles, log: null })
    assert(res.disarmed === false, 'explicit opt-in should not disarm')
    assert(!('OLLBUFF_KEY_ENV' in optIn), 'OLLBUFF_KEY_ENV should not be written for opt-in')
    assert(res.healed.length === 0, 'explicit opt-in should skip profile healing')
  })

  check('defaultProfilesRoot uses LOCALAPPDATA/Arcodeapp/freebuff/profiles', () => {
    const base = process.platform === 'win32' ? 'C:\\Sandbox' : '/sandbox'
    const rootPath = guard.defaultProfilesRoot({ LOCALAPPDATA: base })
    const expected = path.join(base, 'Arcodeapp', 'freebuff', 'profiles')
    assert(rootPath === expected, `unexpected root: ${rootPath}`)
  })

  for (const rel of ['index.js', 'arcode-freebuff-guard.js']) {
    check(`src and app match for out/main/${rel}`, () => {
      const src = path.join(root, 'src', 'desktop', 'out', 'main', rel)
      const app = path.join(root, 'app', 'desktop-pkg', 'out', 'main', rel)
      assert(fs.existsSync(app), `missing staged file: ${app}`)
      assert(sha(src) === sha(app), 'hashes differ; mirror the file to app/desktop-pkg')
    })
  }

  // Real freebuff.exe binary check (skipped if the runtime tree is absent).
  const freebuffExe = path.join(root, 'app', 'freebuff', 'freebuff.exe')
  if (fs.existsSync(freebuffExe)) {
    const baseEnv = {
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      FREEBUFF_MODE: 'true',
      CODEBUFF_CLI_VERSION: '1.0.0',
      OLLIFBUFF_SKIP_PROFILE: '1',
      NEXT_PUBLIC_CB_ENVIRONMENT: 'prod',
      NEXT_PUBLIC_CODEBUFF_APP_URL: 'https://www.codebuff.com',
      NEXT_PUBLIC_FREEBUFF_APP_URL: 'https://freebuff.com',
      NEXT_PUBLIC_SUPPORT_EMAIL: 'support@codebuff.com',
      NEXT_PUBLIC_POSTHOG_API_KEY: 'dummy',
      NEXT_PUBLIC_POSTHOG_HOST_URL: 'https://eu.i.posthog.com',
      NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: 'dummy',
      NEXT_PUBLIC_STRIPE_CUSTOMER_PORTAL: 'https://billing.stripe.com/p/login/dummy',
      NEXT_PUBLIC_WEB_PORT: '3000',
      OPENAI_BASE_URL: 'https://tokenharbor.ai/v1',
      OPENAI_API_KEY: 'probe-key',
    }
    const runFreebuff = (name, extra) => {
      const dir = path.join(sandbox, name)
      fs.mkdirSync(dir, { recursive: true })
      const childEnv = { ...baseEnv, FREEBUFF_CONFIG_DIR: dir, ...extra }
      const r = spawnSync(freebuffExe, ['--version'], { env: childEnv, timeout: 30000, windowsHide: true, encoding: 'utf8' })
      assert(!r.error, `spawn failed: ${r.error ? r.error.message : ''}`)
      assert(r.status === 0, `exit ${r.status}: ${(r.stderr || '').slice(0, 200)}`)
      return dir
    }

    check('real freebuff.exe with ambient OPENAI_BASE_URL seeds BYOK when unguarded (control)', () => {
      const dir = runFreebuff('fb-control', {})
      const settings = readJson(path.join(dir, 'settings.json'))
      assert(settings.byokConnection && settings.byokConnection.id === AUTO_BYOK_ID, 'control run did not seed auto BYOK')
      assert(settings.byokConnection.model === 'gpt-4o-mini', 'control run model changed')
      const connections = readJson(path.join(dir, 'byok', 'connections.json'))
      assert(Array.isArray(connections) && connections.some((c) => c.id === AUTO_BYOK_ID && c.name === 'oLLbuff local'), 'control connections missing auto entry')
    })

    check('real freebuff.exe stays on Freebuff session when guarded (OLLBUFF_KEY_ENV disarmed)', () => {
      const dir = runFreebuff('fb-guarded', { OLLBUFF_KEY_ENV: '0' })
      const settingsPath = path.join(dir, 'settings.json')
      const settings = fs.existsSync(settingsPath) ? readJson(settingsPath) : {}
      assert(!settings.byokConnection, 'guarded run still wrote byokConnection')
      assert(!fs.existsSync(path.join(dir, 'byok', 'connections.json')), 'guarded run wrote byok/connections.json')
    })

    check('real freebuff.exe honors explicit OLLBUFF_BASE_URL opt-in with OLLBUFF_MODEL', () => {
      const dir = runFreebuff('fb-optin', { OLLBUFF_BASE_URL: 'https://byok.example/v1', OLLBUFF_MODEL: 'my-model', OLLBUFF_KEY_ENV: 'OPENAI_API_KEY' })
      const settings = readJson(path.join(dir, 'settings.json'))
      assert(settings.byokConnection && settings.byokConnection.id === AUTO_BYOK_ID, 'opt-in did not seed BYOK')
      assert(settings.byokConnection.model === 'my-model', `opt-in model mismatch: ${settings.byokConnection.model}`)
      const connections = readJson(path.join(dir, 'byok', 'connections.json'))
      assert(connections.some((c) => c.baseUrl === 'https://byok.example/v1' && c.model === 'my-model'), 'opt-in connection mismatch')
    })
  } else {
    console.log('  [skip] real freebuff.exe probe (app/freebuff/freebuff.exe missing)')
  }
} finally {
  try { fs.rmSync(sandbox, { recursive: true, force: true }) } catch {}
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
