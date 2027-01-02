import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { startServer, type RunningServer } from '../src/server.js'
import { seal, open, sealJSON, openJSON, randomToken } from '../src/crypto.js'
import { b64u } from '../src/util.js'

let srv: RunningServer
let base = ''
let home = ''
let dl = ''

const adminHeaders = () => ({ 'x-admin-token': srv.adminToken })
const admin = (p: string, init?: RequestInit) =>
  fetch(base + '/api/admin' + p, { ...init, headers: { ...(init?.headers ?? {}), ...adminHeaders() } })

interface Phone {
  id: string
  key: Uint8Array
  aad: (purpose: string, extra?: string) => string
  envelope: (purpose: string, obj: Record<string, unknown>) => string
  post: (p: string, purpose: string, obj: Record<string, unknown>) => Promise<Response>
}

function phoneFrom(id: string, key: Uint8Array): Phone {
  const aad = (purpose: string, extra = '') => `wd1|${id}|${purpose}${extra ? '|' + extra : ''}`
  const envelope = (purpose: string, obj: Record<string, unknown>) =>
    JSON.stringify({ p: sealJSON(key, { ...obj, ts: Date.now(), jti: randomToken(9) }, aad(purpose)) })
  const post = (p: string, purpose: string, obj: Record<string, unknown>) =>
    fetch(base + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': id },
      body: envelope(purpose, obj),
    })
  return { id, key, aad, envelope, post }
}

function makePhone(pairUrl: string): Phone {
  const frag = pairUrl.split('#')[1] as string
  // format du fragment : id.cléB64.instanceId (l'instanceId lie l'appairage au PC)
  const parts = frag.split('.')
  return phoneFrom(parts[0] as string, b64u.dec(parts[1] as string))
}

async function pairPhone(): Promise<Phone> {
  const res = await admin('/pair/new', { method: 'POST' })
  expect(res.status).toBe(200)
  const { url } = (await res.json()) as { url: string }
  const phone = makePhone(url)
  const hello = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'iPhone de test', platform: 'iphone' })
  expect(hello.status).toBe(200)
  const body = (await hello.json()) as { p: string }
  const decoded = openJSON<{ desktopName: string; newKey?: string }>(phone.key, body.p, phone.aad('hello:res'))
  expect(decoded.desktopName.length).toBeGreaterThan(0)
  // rotation de clé au 1er hello : on adopte la clé de session pour la suite.
  return decoded.newKey ? phoneFrom(phone.id, b64u.dec(decoded.newKey)) : phone
}

// Plusieurs téléphones sur ce PC de test : seul le premier voit d'office le
// presse-papiers du PC. On l'active ici comme le ferait la fenêtre Appareil.
async function shareClip(phone: Phone): Promise<void> {
  const r = await admin(`/device/${phone.id}/clipshare`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  })
  expect(r.status).toBe(200)
}

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-home-'))
  dl = path.join(home, 'dl')
  process.env.FLITDROP_DOWNLOADS = dl
  srv = await startServer({ port: 0, home, disableClipboard: true })
  base = `http://127.0.0.1:${srv.port}`
})

afterAll(async () => {
  await srv.close()
  delete process.env.FLITDROP_DOWNLOADS
})

describe('admin', () => {
  it('refuse sans jeton', async () => {
    const r = await fetch(base + '/api/admin/state')
    expect(r.status).toBe(401)
  })
  it('donne l’état avec jeton', async () => {
    const r = await admin('/state')
    expect(r.status).toBe(200)
    const s = (await r.json()) as { product: string }
    expect(s.product).toBe('Flitdrop')
  })
})

describe('transfert téléphone -> PC', () => {
  it('appairage, envoi chiffré multi-chunks, nom hostile neutralisé', async () => {
    const phone = await pairPhone()
    const size = 3_500_000
    const data = crypto.randomBytes(size)
    const chunkSize = 1_000_000
    const chunks = Math.ceil(size / chunkSize)

    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: '..\\..\\évil rapport*.pdf', size, mime: 'application/pdf', chunkSize, chunks },
    })
    expect(initRes.status).toBe(200)
    const initBody = (await initRes.json()) as { p: string }
    const { transferId } = openJSON<{ transferId: string }>(phone.key, initBody.p, phone.aad('init:res'))

    for (let n = 0; n < chunks; n++) {
      const slice = data.subarray(n * chunkSize, Math.min((n + 1) * chunkSize, size))
      const sealed = seal(phone.key, slice, phone.aad('chunk', `${transferId}|${n}`))
      const r = await fetch(`${base}/api/phone/transfer/${transferId}/chunk/${n}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
        body: sealed as unknown as BodyInit,
      })
      expect(r.status).toBe(200)
    }

    const fin = await phone.post(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
    expect(fin.status).toBe(200)
    const finBody = (await fin.json()) as { p: string }
    const { name } = openJSON<{ name: string }>(phone.key, finBody.p, phone.aad('finish:res'))
    expect(name).toBe('évil rapport.pdf')

    const written = fs.readFileSync(path.join(dl, name))
    expect(written.length).toBe(size)
    expect(crypto.createHash('sha256').update(written).digest('hex')).toBe(
      crypto.createHash('sha256').update(data).digest('hex')
    )
  })

  it('reprend un transfert interrompu via l’endpoint de statut', async () => {
    const phone = await pairPhone()
    const size = 2_500_000
    const data = crypto.randomBytes(size)
    const chunkSize = 500_000
    const chunks = Math.ceil(size / chunkSize) // 5
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'reprise.bin', size, chunkSize, chunks },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    const sendChunk = (nn: number) => {
      const slice = data.subarray(nn * chunkSize, Math.min((nn + 1) * chunkSize, size))
      const sealed = seal(phone.key, slice, phone.aad('chunk', `${transferId}|${nn}`))
      return fetch(`${base}/api/phone/transfer/${transferId}/chunk/${nn}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
        body: sealed as unknown as BodyInit,
      })
    }
    expect((await sendChunk(0)).status).toBe(200)
    expect((await sendChunk(1)).status).toBe(200)
    // le téléphone « revient » et demande où il en est
    const st = await fetch(`${base}/api/phone/transfer/${transferId}/status`, { headers: { 'x-wd-device': phone.id } })
    expect(st.status).toBe(200)
    const { received } = (await st.json()) as { received: number }
    expect(received).toBe(2)
    for (let nn = received; nn < chunks; nn++) expect((await sendChunk(nn)).status).toBe(200)
    const fin = await phone.post(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
    expect(fin.status).toBe(200)
    const written = fs.readFileSync(path.join(dl, 'reprise.bin'))
    expect(Buffer.compare(written, data)).toBe(0)
  })

  it('accepte la ré-émission idempotente d’un chunk déjà reçu', async () => {
    const phone = await pairPhone()
    const data = crypto.randomBytes(600_000)
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'retry.bin', size: data.length, chunkSize: 500_000, chunks: 2 },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    const sealed0 = seal(phone.key, data.subarray(0, 500_000), phone.aad('chunk', `${transferId}|0`))
    const send = (body: Uint8Array, n: number) =>
      fetch(`${base}/api/phone/transfer/${transferId}/chunk/${n}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
        body: body as unknown as BodyInit,
      })
    expect((await send(sealed0, 0)).status).toBe(200)
    // ré-émission du même chunk (reprise réseau) : ack sans double écriture
    const dup = await send(sealed0, 0)
    expect(dup.status).toBe(200)
    expect(((await dup.json()) as { received: number }).received).toBe(1)
    const sealed1 = seal(phone.key, data.subarray(500_000), phone.aad('chunk', `${transferId}|1`))
    expect((await send(sealed1, 1)).status).toBe(200)
    const fin = await phone.post(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
    expect(fin.status).toBe(200)
  })

  it('accepte les chunks dans le désordre (envoi parallèle) et reconstruit le fichier', async () => {
    const phone = await pairPhone()
    const size = 1_600_000
    const data = crypto.randomBytes(size)
    const chunkSize = 500_000
    const chunks = Math.ceil(size / chunkSize) // 4, dernier = 100_000
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'desordre.bin', size, chunkSize, chunks },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    const sendChunk = (nn: number) => {
      const slice = data.subarray(nn * chunkSize, Math.min((nn + 1) * chunkSize, size))
      const sealed = seal(phone.key, slice, phone.aad('chunk', `${transferId}|${nn}`))
      return fetch(`${base}/api/phone/transfer/${transferId}/chunk/${nn}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
        body: sealed as unknown as BodyInit,
      })
    }
    // ordre volontairement mélangé, envoyés EN PARALLÈLE
    const results = await Promise.all([3, 1, 0, 2].map(sendChunk))
    for (const r of results) expect(r.status).toBe(200)
    const st = (await (
      await fetch(`${base}/api/phone/transfer/${transferId}/status`, { headers: { 'x-wd-device': phone.id } })
    ).json()) as { received: number; have: number[] }
    expect(st.received).toBe(4)
    expect([...st.have].sort((a, b) => a - b)).toEqual([0, 1, 2, 3])
    const fin = await phone.post(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
    expect(fin.status).toBe(200)
    const written = fs.readFileSync(path.join(dl, 'desordre.bin'))
    expect(Buffer.compare(written, data)).toBe(0)
  })

  it('des envois concurrents du MÊME chunk ne cassent pas finish()', async () => {
    const phone = await pairPhone()
    const size = 1_000_000
    const data = crypto.randomBytes(size)
    const chunkSize = 500_000
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'dup.bin', size, chunkSize, chunks: 2 },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    const sendChunk = (nn: number) => {
      const slice = data.subarray(nn * chunkSize, Math.min((nn + 1) * chunkSize, size))
      const sealed = seal(phone.key, slice, phone.aad('chunk', `${transferId}|${nn}`))
      return fetch(`${base}/api/phone/transfer/${transferId}/chunk/${nn}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
        body: sealed as unknown as BodyInit,
      })
    }
    // le chunk 0 est envoyé 3× EN PARALLÈLE (réémissions concurrentes) + le chunk 1
    const rs = await Promise.all([sendChunk(0), sendChunk(0), sendChunk(0), sendChunk(1)])
    for (const r of rs) expect(r.status).toBe(200)
    const fin = await phone.post(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
    expect(fin.status).toBe(200) // octets non double-comptés -> bytes === size
    const written = fs.readFileSync(path.join(dl, 'dup.bin'))
    expect(Buffer.compare(written, data)).toBe(0)
  })

  it('rejette un chunk de taille incorrecte', async () => {
    const phone = await pairPhone()
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'badlen.bin', size: 300, chunkSize: 200, chunks: 2 },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    // le chunk 0 doit faire exactement 200 o ; on en envoie 150 -> refus
    const bad = seal(phone.key, crypto.randomBytes(150), phone.aad('chunk', `${transferId}|0`))
    const r = await fetch(`${base}/api/phone/transfer/${transferId}/chunk/0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
      body: bad as unknown as BodyInit,
    })
    expect(r.status).toBe(400)
  })

  it('rejette un chunk altéré', async () => {
    const phone = await pairPhone()
    const initRes = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'tamper.bin', size: 100, chunkSize: 100, chunks: 1 },
    })
    const { transferId } = openJSON<{ transferId: string }>(
      phone.key,
      ((await initRes.json()) as { p: string }).p,
      phone.aad('init:res')
    )
    const sealed = seal(phone.key, crypto.randomBytes(100), phone.aad('chunk', `${transferId}|0`))
    sealed[40] = ((sealed[40] as number) ^ 0xff) & 0xff
    const r = await fetch(`${base}/api/phone/transfer/${transferId}/chunk/0`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-wd-device': phone.id },
      body: sealed as unknown as BodyInit,
    })
    expect(r.status).toBe(403)
  })

  it('rejette le rejeu d’une enveloppe init', async () => {
    const phone = await pairPhone()
    const body = phone.envelope('init', { meta: { name: 'a.bin', size: 10, chunkSize: 10, chunks: 1 } })
    const send = () =>
      fetch(base + '/api/phone/transfer/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-wd-device': phone.id },
        body,
      })
    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(403)
  })

  it('rejette un appareil inconnu et une taille excessive', async () => {
    const fake = await fetch(base + '/api/phone/hello', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': 'inconnu123' },
      body: JSON.stringify({ p: 'xxxx' }),
    })
    expect(fake.status).toBe(403)

    const phone = await pairPhone()
    const tooBig = await phone.post('/api/phone/transfer/init', 'init', {
      meta: { name: 'big.bin', size: (srv.cfg.maxFileMB + 1) * 1024 * 1024, chunkSize: 1_000_000, chunks: 99999999 },
    })
    expect([400, 413]).toContain(tooBig.status)
  })
})

describe('texte -> presse-papiers', () => {
  it('reçoit un texte chiffré', async () => {
    const phone = await pairPhone()
    const r = await phone.post('/api/phone/text', 'text', { text: 'code wifi: été-2026', mode: 'clip' })
    expect(r.status).toBe(200)
    const body = (await r.json()) as { p: string }
    const res = openJSON<{ ok: boolean }>(phone.key, body.p, phone.aad('text:res'))
    expect(res.ok).toBe(true)
  })

  it('alimente l’historique du presse-papiers, copiable et effaçable', async () => {
    const phone = await pairPhone()
    const marker = `note historique ${Date.now()}`
    const r = await phone.post('/api/phone/text', 'text', { text: marker, mode: 'clip' })
    expect(r.status).toBe(200)

    const st = (await (await admin('/state')).json()) as {
      clipHistory: { id: string; text: string; source: string }[]
      config: { clipHistoryEnabled: boolean }
    }
    expect(st.config.clipHistoryEnabled).toBe(true)
    const entry = st.clipHistory.find((e) => e.text === marker)
    expect(entry).toBeDefined()
    expect(entry!.source).toBe('iPhone de test')

    // re-copier depuis l'historique (clipboard désactivé en test : no-op mais 200)
    const copy = await admin(`/cliphistory/${entry!.id}/copy`, { method: 'POST' })
    expect(copy.status).toBe(200)
    // mettre à disposition du téléphone
    const tophone = await admin(`/cliphistory/${entry!.id}/tophone`, { method: 'POST' })
    expect(tophone.status).toBe(200)
    // suppression unitaire puis globale
    expect((await admin(`/cliphistory/${entry!.id}/remove`, { method: 'POST' })).status).toBe(200)
    expect((await admin('/cliphistory/clear', { method: 'POST' })).status).toBe(200)
    const st2 = (await (await admin('/state')).json()) as { clipHistory: unknown[] }
    expect(st2.clipHistory.length).toBe(0)
  })
})

describe('raccourci iOS (jeton)', () => {
  it('upload multipart avec jeton valide, refus sinon', async () => {
    const phone = await pairPhone()
    const state = (await (await admin('/state')).json()) as { devices: { id: string; shortcutToken: string }[] }
    const token = state.devices.find((d) => d.id === phone.id)?.shortcutToken as string

    const fd = new FormData()
    const payload = crypto.randomBytes(20_000)
    fd.append('file', new Blob([payload], { type: 'image/jpeg' }), 'IMG_0042.JPG')
    const ok = await fetch(`${base}/api/shortcut/upload?t=${token}`, { method: 'POST', body: fd })
    expect(ok.status).toBe(200)
    const saved = fs.readFileSync(path.join(dl, 'IMG_0042.JPG'))
    expect(Buffer.compare(saved, payload)).toBe(0)

    const bad = await fetch(`${base}/api/shortcut/upload?t=jetonbidon12345`, { method: 'POST', body: fd })
    expect(bad.status).toBe(401)
  })

  it('texte via raccourci', async () => {
    const phone = await pairPhone()
    const state = (await (await admin('/state')).json()) as { devices: { id: string; shortcutToken: string }[] }
    const token = state.devices.find((d) => d.id === phone.id)?.shortcutToken as string
    const r = await fetch(`${base}/api/shortcut/text?t=${token}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'coucou depuis le raccourci',
    })
    expect(r.status).toBe(200)
  })
})

describe('PC -> téléphone (outbox)', () => {
  it('texte mis à disposition puis vu par le téléphone', async () => {
    const phone = await pairPhone()
    const add = await admin('/outbox/text', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'lien: https://exemple.fr' }),
    })
    expect(add.status).toBe(200)
    const poll = await phone.post('/api/phone/outbox', 'outbox', {})
    expect(poll.status).toBe(200)
    const body = (await poll.json()) as { p: string }
    const { items } = openJSON<{ items: { kind: string; text?: string }[] }>(phone.key, body.p, phone.aad('outbox:res'))
    expect(items.some((i) => i.kind === 'text' && i.text === 'lien: https://exemple.fr')).toBe(true)
  })

  it('fichier téléchargé en frames chiffrées, intègre', async () => {
    const phone = await pairPhone()
    const payload = crypto.randomBytes(9_000_000)
    const fd = new FormData()
    fd.append('file', new Blob([payload]), 'video.mp4')
    const up = await admin('/outbox/file', { method: 'POST', body: fd })
    expect(up.status).toBe(200)

    const poll = await phone.post('/api/phone/outbox', 'outbox', {})
    const { items } = openJSON<{ items: { id: string; kind: string; name?: string; size?: number }[] }>(
      phone.key,
      ((await poll.json()) as { p: string }).p,
      phone.aad('outbox:res')
    )
    const file = items.find((i) => i.kind === 'file' && i.name === 'video.mp4')
    expect(file).toBeDefined()

    const dlRes = await phone.post(`/api/phone/outbox/${file!.id}/download`, 'download', { itemId: file!.id })
    expect(dlRes.status).toBe(200)
    const raw = new Uint8Array(await dlRes.arrayBuffer())
    const parts: Uint8Array[] = []
    let off = 0
    let frame = 0
    while (off < raw.length) {
      const len = new DataView(raw.buffer, raw.byteOffset + off, 4).getUint32(0)
      const sealed = raw.subarray(off + 4, off + 4 + len)
      parts.push(open(phone.key, sealed, phone.aad('dl', `${file!.id}|${frame}`)))
      off += 4 + len
      frame++
    }
    const joined = Buffer.concat(parts.map((p) => Buffer.from(p)))
    expect(joined.length).toBe(payload.length)
    expect(Buffer.compare(joined, payload)).toBe(0)
  })
})

describe('listes du téléphone versionnées (rien de neuf = quelques octets)', () => {
  const read = async <T,>(phone: Phone, route: string, purpose: string, obj: Record<string, unknown>) => {
    const r = await phone.post(route, purpose, obj)
    expect(r.status).toBe(200)
    const text = await r.text()
    return { size: text.length, body: openJSON<T>(phone.key, (JSON.parse(text) as { p: string }).p, phone.aad(purpose + ':res')) }
  }
  type OutboxRes = { unchanged?: boolean; v?: string; items?: { id: string; text?: string }[]; desktopName?: string }
  type ClipRes = { unchanged?: boolean; v?: string; items?: { text: string }[]; enabled?: boolean }

  it('file d’envoi : liste complète, puis « rien de neuf », puis la nouveauté', async () => {
    const phone = await pairPhone()
    await admin('/outbox/text', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(20_000) }),
    })
    const full = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', {})
    expect(full.body.items?.length).toBeGreaterThan(0)
    expect(typeof full.body.v).toBe('string')
    const same = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', { since: full.body.v })
    expect(same.body).toEqual({ unchanged: true, v: full.body.v })
    expect(same.size).toBeLessThan(300)
    expect(full.size).toBeGreaterThan(20_000)
    // un nouvel élément : liste complète avec une autre étiquette
    await admin('/outbox/text', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'nouveau lien' }),
    })
    const next = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', { since: full.body.v })
    expect(next.body.unchanged).toBeUndefined()
    expect(next.body.v).not.toBe(full.body.v)
    expect(next.body.items?.[0]?.text).toBe('nouveau lien')
    // retrait sur le PC : la liste change aussi
    const rm = await admin(`/outbox/${next.body.items![0]!.id}/remove`, { method: 'POST' })
    expect(rm.status).toBe(200)
    const afterRm = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', { since: next.body.v })
    expect(afterRm.body.unchanged).toBeUndefined()
    expect(afterRm.body.items?.some((i) => i.text === 'nouveau lien')).toBe(false)
  })

  it('ancienne page sans étiquette : toujours la liste complète', async () => {
    const phone = await pairPhone()
    const a = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', {})
    const b = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', {})
    expect(Array.isArray(a.body.items)).toBe(true)
    expect(b.body.items).toEqual(a.body.items)
    expect(b.body.desktopName).toBe(a.body.desktopName)
  })

  it('une étiquette fausse ou périmée donne la liste complète', async () => {
    const phone = await pairPhone()
    const r = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', { since: 'autre-lancement.0.0' })
    expect(Array.isArray(r.body.items)).toBe(true)
    const r2 = await read<ClipRes>(phone, '/api/phone/cliphistory', 'cliphistory', { since: 12 })
    expect(Array.isArray(r2.body.items)).toBe(true)
  })

  it('mots de passe : masqués par défaut, jamais gardés si on le demande', async () => {
    const phone = await pairPhone()
    await shareClip(phone)
    const post = (body: object) => admin('/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const seen = async () => (await read<ClipRes & { mask?: boolean; me?: string }>(phone, '/api/phone/cliphistory', 'cliphistory', {})).body
    expect((await seen()).mask).toBe(true)
    await post({ clipSkipSecrets: true })
    await phone.post('/api/phone/text', 'text', { text: 'Chaton-Bleu42!', mode: 'clip' })
    expect((await seen()).items?.some((i) => i.text === 'Chaton-Bleu42!')).toBe(false)
    await post({ clipSkipSecrets: false, clipMaskSecrets: false })
    await phone.post('/api/phone/text', 'text', { text: 'Chaton-Rouge43!', mode: 'clip' })
    const after = await seen()
    expect(after.mask).toBe(false)
    expect(after.items?.[0]?.text).toBe('Chaton-Rouge43!')
    await post({ clipMaskSecrets: true })
  })

  it('historique du presse-papiers : « rien de neuf », puis nouvelle copie et réglages', async () => {
    const phone = await pairPhone()
    await shareClip(phone)
    await phone.post('/api/phone/text', 'text', { text: 'version 1', mode: 'clip' })
    const full = await read<ClipRes>(phone, '/api/phone/cliphistory', 'cliphistory', {})
    expect(full.body.items?.[0]?.text).toBe('version 1')
    const same = await read<ClipRes>(phone, '/api/phone/cliphistory', 'cliphistory', { since: full.body.v })
    expect(same.body).toEqual({ unchanged: true, v: full.body.v })
    await phone.post('/api/phone/text', 'text', { text: 'version 2', mode: 'clip' })
    const next = await read<ClipRes>(phone, '/api/phone/cliphistory', 'cliphistory', { since: full.body.v })
    expect(next.body.items?.[0]?.text).toBe('version 2')
    // réglage (nom du PC, historique coupé...) : la liste est renvoyée
    const set = await admin('/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceName: 'PC renommé' }),
    })
    expect(set.status).toBe(200)
    const afterSet = await read<ClipRes>(phone, '/api/phone/cliphistory', 'cliphistory', { since: next.body.v })
    expect(afterSet.body.unchanged).toBeUndefined()
    const box = await read<OutboxRes>(phone, '/api/phone/outbox', 'outbox', {})
    expect(box.body.desktopName).toBe('PC renommé')
  })
})

describe('confidentialité : liaison au PC + historique téléphone', () => {
  it('le téléphone voit l’historique du presse-papiers du PC', async () => {
    const phone = await pairPhone()
    await shareClip(phone)
    await phone.post('/api/phone/text', 'text', { text: 'note synchro test', mode: 'clip' })
    const r = await phone.post('/api/phone/cliphistory', 'cliphistory', {})
    expect(r.status).toBe(200)
    const { items, enabled } = openJSON<{ items: { text: string }[]; enabled: boolean }>(
      phone.key,
      ((await r.json()) as { p: string }).p,
      phone.aad('cliphistory:res')
    )
    expect(enabled).toBe(true)
    expect(items.some((i) => i.text === 'note synchro test')).toBe(true)
  })

  it('un appairage lié à un autre PC (instanceId différent) est refusé', async () => {
    const phone = await pairPhone()
    const original = srv.cfg.instanceId
    // simule un AUTRE PC répondant à la même adresse : l'appareil ne lui appartient pas
    srv.cfg.instanceId = 'instance-d-un-autre-pc'
    const r = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'x', platform: 'iphone' })
    expect(r.status).toBe(409)
    srv.cfg.instanceId = original
    // une fois la bonne identité rétablie, le même appareil repasse
    const ok = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'x', platform: 'iphone' })
    expect(ok.status).toBe(200)
  })

  it('réinitialiser ce PC oublie tous les appareils appairés', async () => {
    const phone = await pairPhone()
    const before = await phone.post('/api/phone/outbox', 'outbox', {})
    expect(before.status).toBe(200)
    const reset = await admin('/reset', { method: 'POST' })
    expect(reset.status).toBe(200)
    const after = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'x', platform: 'iphone' })
    expect(after.status).toBe(403)
  })

  it('rotation make-before-break : une réponse hello perdue ne bloque pas le téléphone', async () => {
    const res = await admin('/pair/new', { method: 'POST' })
    const { url } = (await res.json()) as { url: string }
    const phone = makePhone(url) // clé du QR (K0)
    const h1 = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'iPhone', platform: 'iphone' })
    expect(h1.status).toBe(200) // réponse « perdue » : on ne l'exploite pas
    // le téléphone re-tente hello sous K0 (comme s'il n'avait rien reçu) : accepté,
    // et la MÊME clé de session est re-renvoyée
    const h2 = await phone.post('/api/phone/hello', 'hello', { deviceLabel: 'iPhone', platform: 'iphone' })
    expect(h2.status).toBe(200)
    const decoded = openJSON<{ newKey?: string }>(
      phone.key,
      ((await h2.json()) as { p: string }).p,
      phone.aad('hello:res')
    )
    expect(typeof decoded.newKey).toBe('string')
  })

  it('la clé du QR est consommée APRÈS confirmation : une photo du QR ne vaut alors plus rien', async () => {
    const res = await admin('/pair/new', { method: 'POST' })
    const { url } = (await res.json()) as { url: string }
    const real0 = makePhone(url) // clé du QR (K0)
    const h1 = await real0.post('/api/phone/hello', 'hello', { deviceLabel: 'iPhone', platform: 'iphone' })
    expect(h1.status).toBe(200)
    const decoded = openJSON<{ newKey?: string }>(
      real0.key,
      ((await h1.json()) as { p: string }).p,
      real0.aad('hello:res')
    )
    expect(typeof decoded.newKey).toBe('string')
    // le vrai téléphone adopte la clé de session et s'en sert (=> promotion, K0 abandonnée)
    const real1 = phoneFrom(real0.id, b64u.dec(decoded.newKey as string))
    const confirm = await real1.post('/api/phone/outbox', 'outbox', {})
    expect(confirm.status).toBe(200)
    // désormais une photo du QR (clé K0) est refusée
    const attacker = makePhone(url)
    const h2 = await attacker.post('/api/phone/hello', 'hello', { deviceLabel: 'pirate', platform: 'iphone' })
    expect(h2.status).toBe(403)
  })

  it('le partage par Raccourci peut être désactivé', async () => {
    const original = srv.cfg.shortcutsEnabled
    srv.cfg.shortcutsEnabled = false
    const r = await fetch(`${base}/api/shortcut/clipboard?t=${'a'.repeat(20)}`)
    expect(r.status).toBe(403)
    srv.cfg.shortcutsEnabled = original
  })
})
