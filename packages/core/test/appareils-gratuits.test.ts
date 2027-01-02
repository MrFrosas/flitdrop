import { afterEach, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startServer, type RunningServer } from '../src/server.js'
import { pausedDevices } from '../src/pairing.js'
import { loadConfig } from '../src/config.js'
import { openJSON, randomToken, sealJSON } from '../src/crypto.js'
import { b64u } from '../src/util.js'

// Version gratuite d'une installation neuve : un appareil de chaque sorte. Le
// dernier relié sert, l'autre est en pause ; rien n'est effacé.

const d = (id: string, platform: string, at: number, hw?: string, status: 'active' | 'pending' = 'active') => ({ id, platform, status, createdAt: new Date(at * 1000).toISOString(), hw })

describe('quels appareils sont en pause', () => {
  it('un de chaque sorte : personne en pause', () => {
    expect([...pausedDevices([d('a', 'iphone', 1), d('b', 'android', 2), d('c', 'windows', 3), d('e', 'mac', 4)])]).toEqual([])
  })
  it('deux de la même sorte : le dernier relié sert', () => {
    expect([...pausedDevices([d('a', 'iphone', 1, 'x'), d('b', 'iphone', 2, 'y'), d('c', 'android', 3)])]).toEqual(['a'])
    expect([...pausedDevices([d('b', 'iphone', 2, 'y'), d('a', 'iphone', 1, 'x')])]).toEqual(['a'])
  })
  it('le même modèle relié deux fois, ou un code pas encore scanné : rien', () => {
    expect(pausedDevices([d('a', 'iphone', 1, 'x'), d('b', 'iphone', 2, 'x')]).size).toBe(0)
    expect(pausedDevices([d('a', 'iphone', 1, 'x'), d('b', 'iphone', 2, 'y', 'pending')]).size).toBe(0)
  })
})

let srv: RunningServer | undefined
let home = ''
afterEach(async () => {
  await srv?.close()
  srv = undefined
  fs.rmSync(home, { recursive: true, force: true })
})

async function boot(config: Record<string, unknown>) {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-un-'))
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ installId: 'i'.repeat(16), installedAt: '2026-12-01T00:00:00.000Z', downloadDir: path.join(home, 'dl'), lastVersion: '0.8.0', ...config }))
  let now = Date.parse('2026-12-02T10:00:00.000Z')
  const { publicKey } = crypto.generateKeyPairSync('ed25519')
  let v: string | null = null
  srv = await startServer({
    port: 0,
    home,
    quiet: true,
    disableClipboard: true,
    license: {
      configUrl: 'https://license.test/api/license/config',
      fetchImpl: (async () => new Response(JSON.stringify({ enabled: true, launchedAt: '2026-11-01T00:00:00.000Z', trialDays: 14, earlyDays: 30, displayPrice: { EUR: '5,99 €' } }), { status: 200 })) as unknown as typeof fetch,
      now: () => now,
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64'),
      machineId: async () => 'c0ffee00-1234-4abc-8def-0123456789ab',
      markStore: { read: async () => v, write: async (x: string) => ((v = x), true) },
      systemLocale: 'fr-FR',
    },
  })
  await srv.license.refreshConfig()
  const base = `http://127.0.0.1:${srv.port}`
  const admin = (p: string, body?: unknown) =>
    fetch(base + '/api/admin' + p, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': srv!.adminToken }, body: body === undefined ? undefined : JSON.stringify(body) })
  const post = (id: string, key: Uint8Array, p: string, purpose: string, obj: Record<string, unknown> = {}) =>
    fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-wd-device': id }, body: JSON.stringify({ p: sealJSON(key, { ...obj, ts: Date.now(), jti: randomToken(9) }, `wd1|${id}|${purpose}`) }) })
  const pair = async (platform: string, hw: string) => {
    const { url } = (await (await admin('/pair/new', {})).json()) as { url: string }
    const [id, k] = url.split('#')[1]!.split('.') as [string, string]
    const key = b64u.dec(k)
    const r = await post(id, key, '/api/phone/hello', 'hello', { deviceLabel: hw, platform, hw })
    expect(r.status).toBe(200)
    const a = openJSON<{ newKey?: string }>(key, ((await r.json()) as { p: string }).p, `wd1|${id}|hello:res`)
    const k2 = a.newKey ? b64u.dec(a.newKey) : key
    return { id, pro: async () => { const r = await post(id, k2, '/api/phone/pro', 'pro'); return { status: r.status, body: openJSON<{ plan: string; sale: boolean }>(k2, ((await r.json()) as { p: string }).p, `wd1|${id}|pro:res`) } }, outbox: () => post(id, k2, '/api/phone/outbox', 'outbox') }
  }
  const paused = async () => ((await (await admin('/state')).json()) as { devices: { id: string; paused?: boolean }[] }).devices.filter((x) => x.paused).map((x) => x.id)
  return { admin, pair, paused, later: () => void (now += 20 * 86_400_000) }
}

describe('sur le PC', () => {
  it('installation neuve : tout pendant l’essai, puis un de chaque sorte, et retirer l’autre réveille le premier', async () => {
    const c = await boot({ freeDevices: 'one' })
    const a = await c.pair('iphone', 'A')
    const b = await c.pair('iphone', 'B')
    const g = await c.pair('android', 'G')
    expect(await c.paused()).toEqual([])
    expect((await a.outbox()).status).toBe(200)
    c.later()
    expect(await c.paused()).toEqual([a.id])
    // en pause, le téléphone peut toujours acheter Pro
    expect(await a.pro()).toEqual({ status: 200, body: { plan: 'free', sale: false } })
    const r = await a.outbox()
    expect(r.status).toBe(402)
    expect(((await r.json()) as { code: string }).code).toBe('deviceLimit')
    expect((await b.outbox()).status).toBe(200)
    expect((await g.outbox()).status).toBe(200)
    const st = (await (await c.admin('/state')).json()) as { devices: { id: string; shortcutToken: string }[] }
    const tok = st.devices.find((x) => x.id === a.id)!.shortcutToken
    expect((await fetch(`http://127.0.0.1:${srv!.port}/api/shortcut/text?t=${tok}`, { method: 'POST', body: 'x' })).status).toBe(402)
    expect((await c.admin(`/device/${b.id}/revoke`, {})).status).toBe(200)
    expect(await c.paused()).toEqual([])
    expect((await a.outbox()).status).toBe(200)
  })

  it('installation d’avant la 0.8.0 : tous les appareils restent', async () => {
    const c = await boot({})
    const a = await c.pair('iphone', 'A')
    await c.pair('iphone', 'B')
    c.later()
    expect(await c.paused()).toEqual([])
    expect((await a.outbox()).status).toBe(200)
  })

  it('décidé une fois : neuve « one », ancienne « all »', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-un-'))
    expect(loadConfig(home).freeDevices).toBe('one')
    expect(loadConfig(home).freeDevices).toBe('one')
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ deviceName: 'PC' }))
    expect(loadConfig(home).freeDevices).toBe('all')
  })
})
