import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startServer, type RunningServer } from '../src/server.js'
import { DeviceStore, cleanHw } from '../src/pairing.js'
import { sealJSON, openJSON, randomToken } from '../src/crypto.js'
import { b64u } from '../src/util.js'

// Le même téléphone ne s'affiche qu'une fois sur le PC : un appairage neuf
// (QR rescanné, code tapé dans l'icône de l'écran d'accueil) remplace
// l'ancien, et un autre téléphone identique n'est jamais perdu.

let srv: RunningServer
let base = ''
let home = ''

const admin = (p: string, body?: unknown) =>
  fetch(base + '/api/admin' + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': srv.adminToken },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

type Dev = { id: string; name: string; clipShare: boolean; shortcutToken: string }
const devicesNow = async () => ((await (await admin('/state')).json()) as { devices: Dev[] }).devices

async function hello(id: string, key: Uint8Array, extra: Record<string, unknown> = {}) {
  const aad = (p: string) => `wd1|${id}|${p}`
  const r = await fetch(base + '/api/phone/hello', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wd-device': id },
    body: JSON.stringify({ p: sealJSON(key, { deviceLabel: 'iPhone', platform: 'iphone', hw: '393x852@3|18.1', ...extra, ts: Date.now(), jti: randomToken(9) }, aad('hello')) }),
  })
  expect(r.status).toBe(200)
  const res = openJSON<{ newKey?: string }>(key, ((await r.json()) as { p: string }).p, aad('hello:res'))
  return res.newKey ? b64u.dec(res.newKey) : key
}

async function newPairing() {
  const { url } = (await (await admin('/pair/new', {})).json()) as { url: string }
  const [id, k] = (url.split('#')[1] as string).split('.') as [string, string]
  return { id, key: b64u.dec(k) }
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-same-'))
  process.env.FLITDROP_DOWNLOADS = path.join(home, 'dl')
  srv = await startServer({ port: 0, home, quiet: true, disableClipboard: true })
  base = `http://127.0.0.1:${srv.port}`
})

afterAll(async () => {
  await srv?.close()
  fs.rmSync(home, { recursive: true, force: true })
})

describe('même téléphone rescanné', () => {
  it('avec la preuve de son ancien appairage : un seul téléphone, qui garde son nom et son Raccourci', async () => {
    const a = await newPairing()
    const aKey = await hello(a.id, a.key)
    expect((await admin(`/device/${a.id}/rename`, { name: 'iPhone de Léa' })).status).toBe(200)
    const before = (await devicesNow()).find((d) => d.id === a.id)!
    expect(before.clipShare).toBe(true)

    const b = await newPairing()
    const proof = sealJSON(aKey, { id: b.id, ts: Date.now(), jti: randomToken(9) }, `wd1|${a.id}|replace`)
    await hello(b.id, b.key, { prev: { id: a.id, proof } })
    const list = (await devicesNow()).filter((d) => d.id === a.id || d.id === b.id)
    expect(list.map((d) => d.id)).toEqual([b.id])
    expect(list[0]!.name).toBe('iPhone de Léa')
    expect(list[0]!.clipShare).toBe(true)
    expect(list[0]!.shortcutToken).toBe(before.shortcutToken)
  })

  it('preuve fausse (pas la clé de l’ancien) : l’ancien reste', async () => {
    const a = await newPairing()
    await hello(a.id, a.key, { hw: '1x1@1|1.0' })
    const b = await newPairing()
    const proof = sealJSON(new Uint8Array(32), { id: b.id, ts: Date.now(), jti: randomToken(9) }, `wd1|${a.id}|replace`)
    await hello(b.id, b.key, { hw: '1x1@1|1.0', prev: { id: a.id, proof } })
    const ids = (await devicesNow()).map((d) => d.id)
    expect(ids).toContain(a.id)
    expect(ids).toContain(b.id)
  })
})

describe('anciens appairages du même modèle (DeviceStore)', () => {
  const aged = (dir: string, ids: string[]) => {
    const file = path.join(dir, 'devices.json')
    const list = JSON.parse(fs.readFileSync(file, 'utf8')) as { id: string; createdAt: string; lastSeenAt?: string }[]
    const old = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    for (const d of list) if (ids.includes(d.id)) Object.assign(d, { createdAt: old, lastSeenAt: old })
    fs.writeFileSync(file, JSON.stringify(list))
  }

  it('silencieux et plus ancien : mis de côté ; il revient s’il dit bonjour (autre téléphone identique)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-twins-'))
    let store = new DeviceStore(dir)
    const a = store.create('pc')
    store.activate(a.id, { name: 'iPhone', platform: 'iphone', hw: '393x852@3|18.1' })
    aged(dir, [a.id])
    store = new DeviceStore(dir)
    const b = store.create('pc')
    store.activate(b.id, { name: 'iPhone', platform: 'iphone', hw: '393x852@3|18.1' })
    // autre modèle : jamais concerné
    const c = store.create('pc')
    store.activate(c.id, { name: 'iPhone', platform: 'iphone', hw: '430x932@3|18.1' })
    expect(store.retireTwins(b.id)).toEqual([a.id])
    expect(store.listPublic().map((d) => d.id)).not.toContain(a.id)
    expect(store.get(b.id)!.shortcutToken).toBe(store.get(a.id)!.shortcutToken)
    // l'ancien n'efface jamais le plus récent
    expect(store.retireTwins(a.id)).toEqual([])
    // il revient : les deux restent, plus jamais mis de côté
    expect(store.unretire(a.id)).toBe(true)
    expect(store.listPublic().map((d) => d.id)).toContain(a.id)
    expect(store.get(b.id)!.shortcutToken).not.toBe(store.get(a.id)!.shortcutToken)
    aged(dir, [a.id])
    store = new DeviceStore(dir)
    expect(store.retireTwins(b.id)).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('encore actif il y a moins de 10 minutes : gardé', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-twins-'))
    const store = new DeviceStore(dir)
    const a = store.create('pc')
    store.activate(a.id, { name: 'iPhone', platform: 'iphone', hw: '393x852@3|18.1' })
    const b = store.create('pc')
    store.activate(b.id, { name: 'iPhone', platform: 'iphone', hw: '393x852@3|18.1' })
    expect(store.retireTwins(b.id)).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const DAY = 86_400_000
  /** Un magasin avec des appairages donnés, du plus ancien au plus récent. */
  const stored = (list: { hw?: string; created: number; seen: number; name?: string; platform?: string }[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-sweep-'))
    const iso = (days: number) => new Date(Date.now() - days * DAY).toISOString()
    fs.writeFileSync(
      path.join(dir, 'devices.json'),
      JSON.stringify(
        list.map((d, i) => ({ id: `dev${i}`, keyB64: 'k', shortcutToken: `t${i}`, status: 'active', name: d.name ?? 'iPhone', label: 'iPhone', platform: d.platform ?? 'iphone', hw: d.hw, createdAt: iso(d.created), lastSeenAt: iso(d.seen), clipShare: true }))
      )
    )
    return new DeviceStore(dir)
  }
  const shown = (s: DeviceStore) => s.listPublic().map((d) => d.id)

  it('iOS mis à jour entre les deux (même écran) : un seul iPhone affiché, sans attendre un bonjour', () => {
    const s = stored([{ hw: '393x852@3|18.1', created: 40, seen: 27 }, { hw: '393x852@3|27.0', created: 20, seen: 0.6 }])
    expect(s.sweepTwins()).toEqual([{ kept: 'dev1', gone: ['dev0'] }])
    expect(shown(s)).toEqual(['dev1'])
    expect(s.get('dev1')!.shortcutToken).toBe('t0')
    // l'ancien revient : rien n'est perdu
    expect(s.unretire('dev0')).toBe(true)
    expect(s.sweepTwins()).toEqual([])
  })

  it('appairage d’avant les empreintes, muet depuis plus d’un jour : retiré de la liste', () => {
    const s = stored([{ created: 40, seen: 27 }, { hw: '393x852@3|27.0', created: 20, seen: 0.6 }])
    s.sweepTwins()
    expect(shown(s)).toEqual(['dev1'])
  })

  it('trois appairages du même iPhone : un seul reste', () => {
    const s = stored([{ created: 90, seen: 60 }, { hw: '393x852@3|18.1', created: 40, seen: 27 }, { hw: '393x852@3|27.0', created: 20, seen: 0.1 }])
    s.sweepTwins()
    expect(shown(s)).toEqual(['dev2'])
  })

  it('téléphone changé (autre modèle) : l’ancien part après deux semaines de silence, pas avant', () => {
    const old = (seen: number) => stored([{ hw: '393x852@3|18.1', created: 40, seen }, { hw: '440x956@3|27.0', created: 20, seen: 0 }])
    const before = old(5)
    before.sweepTwins()
    expect(shown(before)).toEqual(['dev0', 'dev1'])
    const after = old(15)
    after.sweepTwins()
    expect(shown(after)).toEqual(['dev1'])
  })

  it('jamais touchés : autre système, autre nom donné par le téléphone, l’ancien encore utilisé', () => {
    const s = stored([{ platform: 'android', created: 90, seen: 60 }, { hw: '393x852@3|18.1', created: 40, seen: 0 }, { hw: '393x852@3|18.1', created: 20, seen: 2 }])
    expect(s.sweepTwins()).toEqual([])
  })

  it('empreinte nettoyée', () => {
    expect(cleanHw('393x852@3|18.1')).toBe('393x852@3|18.1')
    expect(cleanHw('<script>"x"')).toBe('scriptx')
    expect(cleanHw(42)).toBe('')
  })
})

describe('icône de l’écran d’accueil d’un iPhone', () => {
  const HW = '402x874@3|18.7'
  const aadOf = (id: string, p: string) => `wd1|${id}|${p}`
  /** Un bonjour complet : la clé à garder, et la fiche proposée à l'icône. */
  async function hi(id: string, key: Uint8Array, icon: boolean, extra: Record<string, unknown> = {}) {
    const r = await fetch(base + '/api/phone/hello', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': id },
      body: JSON.stringify({ p: sealJSON(key, { deviceLabel: 'iPhone', platform: 'iphone', hw: HW, icon, ...extra, ts: Date.now(), jti: randomToken(9) }, aadOf(id, 'hello')) }),
    })
    expect(r.status).toBe(200)
    const res = openJSON<{ newKey?: string; sameAs?: { id: string; key: string } }>(key, ((await r.json()) as { p: string }).p, aadOf(id, 'hello:res'))
    return { key: res.newKey ? b64u.dec(res.newKey) : key, sameAs: res.sameAs }
  }
  const shown = async (...ids: string[]) => (await devicesNow()).filter((d) => ids.includes(d.id)).map((d) => d.id)

  it('ouverte avec le lien de Safari : le même téléphone, une seule fiche', async () => {
    const a = await newPairing()
    const before = (await devicesNow()).length
    const s = await hi(a.id, a.key, false, { hw: '10x10@1|1.0' })
    await hi(a.id, s.key, false, { hw: '10x10@1|1.0' })
    const i = await hi(a.id, s.key, true, { hw: '10x10@1|1.0' })
    expect(i.sameAs).toBeUndefined()
    expect(await shown(a.id)).toEqual([a.id])
    expect((await devicesNow()).length).toBeLessThanOrEqual(before + 1)
  })

  it('reliée à part avec un code : elle reprend la fiche du téléphone, sans rien perdre', async () => {
    const a = await newPairing()
    const s = await hi(a.id, a.key, false)
    await hi(a.id, s.key, false) // clé de session confirmée
    await admin(`/device/${a.id}/rename`, { name: 'iPhone de Léa' })
    const shortcut = (await devicesNow()).find((d) => d.id === a.id)!.shortcutToken

    const b = await newPairing()
    const i = await hi(b.id, b.key, true)
    expect(i.sameAs?.id).toBe(a.id)
    // tant que l'icône n'a pas confirmé, aucune des deux fiches n'est perdue
    expect((await shown(a.id, b.id)).sort()).toEqual([a.id, b.id].sort())
    await hi(a.id, b64u.dec(i.sameAs!.key), true)
    expect(await shown(a.id, b.id)).toEqual([a.id])
    const kept = (await devicesNow()).find((d) => d.id === a.id)!
    expect(kept).toMatchObject({ name: 'iPhone de Léa', shortcutToken: shortcut })
    // Safari continue avec la même clé
    await hi(a.id, s.key, false)
    expect(await shown(a.id, b.id)).toEqual([a.id])
    await admin(`/device/${a.id}/revoke`, {})
  })

  it('un autre modèle, ou un iPhone ouvert dans Safari, ne reprend jamais la fiche d’un autre', async () => {
    const a = await newPairing()
    const s = await hi(a.id, a.key, false)
    await hi(a.id, s.key, false)
    const other = await newPairing()
    expect((await hi(other.id, other.key, true, { hw: '440x956@3|18.7' })).sameAs).toBeUndefined()
    const safari = await newPairing()
    const k = (await hi(safari.id, safari.key, false)).key
    expect((await hi(safari.id, k, true)).sameAs).toBeUndefined()
  })
})

describe('« Ouvrir Flitdrop sur iPhone » : la page rouverte avec le code de l’ordinateur', () => {
  const raw = async (id: string, key: Uint8Array, extra: Record<string, unknown>) => {
    const aad = (p: string) => `wd1|${id}|${p}`
    const r = await fetch(base + '/api/phone/hello', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': id },
      body: JSON.stringify({ p: sealJSON(key, { deviceLabel: 'iPhone', platform: 'iphone', hw: '402x874@3|26.1', ...extra, ts: Date.now(), jti: randomToken(9) }, aad('hello')) }),
    })
    return openJSON<{ newKey?: string; sameAs?: { id: string; key: string } }>(key, ((await r.json()) as { p: string }).p, aad('hello:res'))
  }
  const again = async (of: string) => {
    const { url } = (await (await admin('/pair/new', { again: of })).json()) as { url: string }
    const [id, k] = (url.split('#')[1] as string).split('.') as [string, string]
    return { id, key: b64u.dec(k) }
  }
  const ids = async () => (await devicesNow()).filter((d) => (d as { status?: string }).status !== 'pending').map((d) => d.id)

  it('le téléphone reprend sa fiche, et son icône marche toujours', async () => {
    const a = await newPairing()
    const aKey = b64u.dec((await raw(a.id, a.key, { icon: false })).newKey!)
    await raw(a.id, aKey, { icon: true })
    const before = await ids()

    const b = await again(a.id)
    const got = (await raw(b.id, b.key, { icon: false })).sameAs!
    expect(got.id).toBe(a.id)
    await raw(got.id, b64u.dec(got.key), { icon: false })
    expect(await ids()).toEqual(before)
    // l'icône d'avant, avec sa clé d'avant
    await raw(a.id, aKey, { icon: true })
    expect(await ids()).toEqual(before)
  })

  it('un autre modèle qui scanne ce code ne prend pas la fiche du premier', async () => {
    const a = await newPairing()
    await raw(a.id, a.key, { icon: false })
    const b = await again(a.id)
    expect((await raw(b.id, b.key, { icon: false, hw: '440x956@3|26.1' })).sameAs).toBeUndefined()
    const c = await again(a.id)
    expect((await raw(c.id, c.key, { icon: false, platform: 'android' })).sameAs).toBeUndefined()
    expect(await ids()).toEqual(expect.arrayContaining([a.id, b.id, c.id]))
  })

  it('un téléphone relié par l’application n’a pas de page à rouvrir ; par la page, si', async () => {
    const app = async (id: string) => (await devicesNow()).find((d) => d.id === id) as unknown as { app: boolean }
    const a = await newPairing()
    const key = b64u.dec((await raw(a.id, a.key, { hw: '375x812@3|26.1' })).newKey!)
    expect((await app(a.id)).app).toBe(true)
    await raw(a.id, key, { hw: '375x812@3|26.1', icon: false })
    expect((await app(a.id)).app).toBe(false)
  })
})
