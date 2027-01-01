import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Phone, box, sha, until, type Box } from './outils.js'
import { disk } from '../src/transfers.js'

// Contrat de reprise (meta.resume, outbox `from` et `tag`), tel que les apps
// mobiles l'utilisent, et anciens clients qui ne le connaissent pas.

const CS = 64 * 1024
const MIO4 = 4 * 1024 * 1024
let pc: Box
let tel: Phone
const part = (b: Buffer, n: number, cs = CS) => b.subarray(n * cs, (n + 1) * cs)
const key = () => crypto.randomBytes(18).toString('base64url')
const files = () => fs.readdirSync(pc.dl).filter((f) => !f.startsWith('.'))
const inTmp = (ext: string) => (fs.existsSync(pc.tmp) ? fs.readdirSync(pc.tmp).filter((f) => f.endsWith(ext) && f !== 'done.json') : [])

beforeAll(async () => {
  pc = await box()
  tel = await Phone.pair(pc)
})
afterAll(() => pc.end())

describe('envoi repris', () => {
  it('annonce resume et dlresume', async () => {
    const h = await tel.call('/hello', 'hello', { deviceLabel: 'iPhone', platform: 'iphone' })
    expect(h.json.features).toEqual(expect.arrayContaining(['speedtest', 'peer', 'resume', 'dlresume']))
  })

  it('coupé à 98 %, app relancée : seuls les 2 % restants repassent', async () => {
    const data = crypto.randomBytes(CS * 99 + 1234)
    const resume = key()
    const a = await tel.init('film.mov', data.length, CS, { resume })
    expect(a).toMatchObject({ status: 200, have: [] })
    expect(a.resumed).toBeUndefined()
    for (let n = 0; n < 98; n++) expect((await tel.chunk(a.transferId, n, part(data, n))).status).toBe(200)
    await pc.restart()
    // client qui ne connaît pas `resume` : l'ancien identifiant répond encore
    const st = await tel.status(a.transferId)
    expect(st.json).toMatchObject({ received: 98, chunks: 100 })
    const b = await tel.init('film.mov', data.length, CS, { resume })
    expect(b).toMatchObject({ status: 200, transferId: a.transferId, resumed: true })
    expect(b.have).toEqual(Array.from({ length: 98 }, (_, i) => i))
    for (const n of [99, 98]) expect((await tel.chunk(b.transferId, n, part(data, n))).status).toBe(200)
    expect((await tel.finish(b.transferId)).json).toMatchObject({ ok: true, name: 'film.mov' })
    expect(sha(path.join(pc.dl, 'film.mov'))).toBe(sha(data))
    const h = (await pc.state()).history.filter((x: any) => x.name === 'film.mov')
    expect(h).toHaveLength(1)
    expect(h[0].status).toBe('ok')
    expect(h[0].error).toBeUndefined()
    expect(inTmp('.part')).toEqual([])
    expect(inTmp('.json')).toEqual([])
  })

  it('plantage : un morceau non noté est redemandé, jamais supposé reçu', async () => {
    const data = crypto.randomBytes(CS * 20)
    const resume = key()
    const { transferId: tid } = await tel.init('plantage.bin', data.length, CS, { resume })
    for (let n = 0; n < 10; n++) await tel.chunk(tid, n, part(data, n))
    await until(() => inTmp('.json').length === 1)
    const note = fs.readFileSync(path.join(pc.tmp, `${tid}.json`))
    const known = (JSON.parse(note.toString()).have as [number, number][]).reduce((s, [x, y]) => s + y - x + 1, 0)
    for (let n = 10; n < 15; n++) await tel.chunk(tid, n, part(data, n))
    // état du disque après un plantage : la dernière note, et un .part dont la
    // fin n'a pas été écrite
    await pc.restart(() => {
      fs.writeFileSync(path.join(pc.tmp, `${tid}.json`), note)
      fs.truncateSync(path.join(pc.tmp, `${tid}.part`), CS * (known - 1) + 10)
    })
    const b = await tel.init('plantage.bin', data.length, CS, { resume })
    expect(b.transferId).toBe(tid)
    expect(b.have).toEqual(Array.from({ length: known - 1 }, (_, i) => i))
    for (let n = known - 1; n < 20; n++) expect((await tel.chunk(tid, n, part(data, n))).status).toBe(200)
    expect((await tel.finish(tid)).status).toBe(200)
    expect(sha(path.join(pc.dl, 'plantage.bin'))).toBe(sha(data))
  })

  it('sans datasync (Windows) : un plantage ne perd rien, une coupure de courant ne garde que le sûr', async () => {
    const before = { ...disk }
    try {
      Object.assign(disk, { lazy: true, safeAfterMs: 500 })
      const data = crypto.randomBytes(CS * 12)
      const resume = key()
      const { transferId: tid } = await tel.init('courant.bin', data.length, CS, { resume })
      const note = () => {
        try {
          return JSON.parse(fs.readFileSync(path.join(pc.tmp, `${tid}.json`), 'utf8'))
        } catch {
          return { have: [], safe: [] }
        }
      }
      for (let n = 0; n < 4; n++) await tel.chunk(tid, n, part(data, n))
      await until(() => note().have.length === 1)
      await new Promise((r) => setTimeout(r, 600))
      for (let n = 4; n < 8; n++) await tel.chunk(tid, n, part(data, n))
      await pc.restart()
      expect(note()).toMatchObject({ have: [[0, 7]], safe: [[0, 3]] })
      const a = await tel.init('courant.bin', data.length, CS, { resume })
      expect(a.have).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
      // la machine a redémarré après la dernière note
      await pc.restart(() => (disk.bootAt = () => Date.now() + 1000))
      const b = await tel.init('courant.bin', data.length, CS, { resume })
      expect(b.transferId).toBe(tid)
      expect(b.have).toEqual([0, 1, 2, 3])
      for (let n = 4; n < 12; n++) await tel.chunk(tid, n, part(data, n))
      expect((await tel.finish(tid)).status).toBe(200)
      expect(sha(path.join(pc.dl, 'courant.bin'))).toBe(sha(data))
    } finally {
      Object.assign(disk, before)
    }
  }, 15_000)

  it('état illisible ou truqué : ignoré et effacé, l’app démarre', async () => {
    await pc.restart(() => {
      fs.mkdirSync(pc.tmp, { recursive: true })
      fs.writeFileSync(path.join(pc.tmp, 'abcdefghijkl.json'), '{"v":1,')
      fs.writeFileSync(path.join(pc.tmp, 'abcdefghijkm.json'), JSON.stringify({ v: 1, id: '../../evil', deviceId: tel.id, size: 5, chunkSize: 5, chunks: 1, have: [[0, 0]], lastActivity: Date.now() }))
      fs.writeFileSync(path.join(pc.tmp, 'abcdefghijkn.json'), JSON.stringify({ v: 1, id: 'abcdefghijkn', deviceId: tel.id, size: 5, chunkSize: 5, chunks: 1, have: [[0, 9e9]], lastActivity: Date.now() }))
      fs.writeFileSync(path.join(pc.tmp, 'abcdefghijkn.part'), 'x')
    })
    expect(inTmp('.json')).toEqual([])
  })

  it('autre taille, autre découpage ou autre appareil : un transfert neuf', async () => {
    const resume = key()
    const a = await tel.init('a.bin', CS * 3, CS, { resume })
    const other = await Phone.pair(pc)
    expect((await other.init('a.bin', CS * 3, CS, { resume })).resumed).toBeUndefined()
    expect((await tel.init('a.bin', CS * 3 + 1, CS, { resume })).resumed).toBeUndefined()
    expect((await tel.init('a.bin', CS * 3, CS / 2, { resume })).resumed).toBeUndefined()
    expect((await tel.init('a.bin', CS * 3, CS, { resume })).transferId).toBe(a.transferId)
  })

  it('le plafond de transferts simultanés ne bloque pas une reprise', async () => {
    const p = await Phone.pair(pc)
    const keys = [key(), key(), key(), key()]
    for (const resume of keys) expect((await p.init('b.bin', CS * 2, CS, { resume })).status).toBe(200)
    const fifth = await p.init('b5.bin', CS * 2, CS, { resume: key() })
    expect(fifth).toMatchObject({ status: 429, code: 'tooManyTransfers' })
    expect(await p.init('b.bin', CS * 2, CS, { resume: keys[0] })).toMatchObject({ status: 200, resumed: true })
  })

  it('resume mal formé : ignoré, comme un ancien client', async () => {
    const p = await Phone.pair(pc)
    for (const resume of ['court', 'x'.repeat(65), 'avec des espaces et é', 42]) {
      const a = await p.init('m.bin', 10, CS, { resume })
      expect(a).toMatchObject({ status: 200, have: [] })
      await p.chunk(a.transferId, 0, Buffer.alloc(10))
      expect((await p.finish(a.transferId)).status).toBe(200)
    }
  })

  it('réponse à « fini » perdue : redemandé, même nom et un seul fichier', async () => {
    const { transferId: tid } = await tel.init('unique.txt', 5, CS, { resume: key() })
    await tel.chunk(tid, 0, Buffer.from('salut'))
    const names = await Promise.all([tel.finish(tid), tel.finish(tid)])
    expect((await tel.finish(tid)).json.name).toBe('unique.txt')
    expect(names.map((x) => x.json.name)).toEqual(['unique.txt', 'unique.txt'])
    expect((await tel.status(tid)).json).toMatchObject({ received: 1, chunks: 1, have: [0] })
    expect(files().filter((f) => f.startsWith('unique'))).toEqual(['unique.txt'])
  })

  it('même morceau envoyé en double en même temps', async () => {
    const data = crypto.randomBytes(3_000_000)
    const { transferId: tid } = await tel.init('double.bin', data.length, data.length)
    const r = await Promise.all([1, 2, 3].map(() => tel.chunk(tid, 0, data)))
    expect(r.map((x) => x.status)).toEqual([200, 200, 200])
    await tel.finish(tid)
    expect(sha(path.join(pc.dl, 'double.bin'))).toBe(sha(data))
  })

  it('morceau abîmé en route : refusé, puis accepté une fois intact', async () => {
    const data = crypto.randomBytes(1_000_000)
    const { transferId: tid } = await tel.init('abime.bin', data.length, data.length)
    expect(await tel.chunk(tid, 0, data, (b) => (b[500_000]! ^= 1))).toMatchObject({ status: 403, json: { code: 'badChunk' } })
    expect((await tel.status(tid)).json.have).toEqual([])
    expect((await tel.finish(tid)).json.code).toBe('transferIncomplete')
    expect((await tel.chunk(tid, 0, data)).status).toBe(200)
    expect((await tel.finish(tid)).status).toBe(200)
    expect(sha(path.join(pc.dl, 'abime.bin'))).toBe(sha(data))
  })

  it('fichier vide : aucun morceau, fini directement', async () => {
    const a = await tel.init('vide.txt', 0, CS)
    expect(a).toMatchObject({ status: 200, have: [] })
    expect((await tel.finish(a.transferId)).json.name).toBe('vide.txt')
    expect(fs.statSync(path.join(pc.dl, 'vide.txt')).size).toBe(0)
  })

  it('deux fichiers du même nom, noms Unicode, trop longs ou interdits sous Windows', async () => {
    const p = await Phone.pair(pc)
    const send = async (name: string, text: string) => {
      const b = Buffer.from(text)
      const { transferId: tid } = await p.init(name, b.length, CS)
      await p.chunk(tid, 0, b)
      return (await p.finish(tid)).json.name as string
    }
    const two = await Promise.all([send('même.txt', 'un'), send('même.txt', 'deux')])
    expect(two.sort()).toEqual(['même (2).txt', 'même.txt'])
    expect(await send('写真 🏝️ été.jpg', 'x')).toBe('写真 🏝️ été.jpg')
    expect(await send('con.txt', 'x')).toBe('_con.txt')
    expect(await send('COM¹.log', 'x')).toBe('_COM¹.log')
    expect(await send('a<b>:"c|?*.txt', 'x')).toBe('abc.txt')
    expect(await send('../../hors/du/dossier.txt', 'x')).toBe('dossier.txt')
    const long = await send('🎬'.repeat(300) + '.mp4', 'x')
    expect(long.endsWith('.mp4')).toBe(true)
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(200)
    for (const n of [...two, long]) expect(fs.existsSync(path.join(pc.dl, n))).toBe(true)
  })

  it('appareil retiré : ses morceaux sont effacés', async () => {
    const p = await Phone.pair(pc)
    const { transferId: tid } = await p.init('reste.bin', CS * 4, CS, { resume: key() })
    await p.chunk(tid, 0, Buffer.alloc(CS))
    await pc.admin(`/device/${p.id}/revoke`, {})
    await until(() => !fs.existsSync(path.join(pc.tmp, `${tid}.part`)))
  })
})

describe('téléchargement repris', () => {
  const offer = async (name: string, data: Uint8Array) => {
    const f = path.join(pc.home, name)
    fs.writeFileSync(f, data)
    await pc.srv.addLocalFiles([f], tel.id)
    const { items } = (await tel.call('/outbox', 'outbox')).json as { items: any[] }
    return { f, item: items.find((i) => i.name === name)! }
  }

  it('trames de 4 Mio, reprise à `from`, indice absolu', async () => {
    const data = crypto.randomBytes(MIO4 * 2 + 777)
    const { item } = await offer('video.mp4', data)
    expect(item.tag).toMatch(/^[\w-]{8,}$/)
    const all = await tel.download(item.id)
    expect(all.frames.map((f) => f.length)).toEqual([MIO4, MIO4, 777])
    expect(sha(Buffer.concat(all.frames))).toBe(sha(data))
    const rest = await tel.download(item.id, { from: 1, tag: item.tag })
    expect(sha(Buffer.concat(rest.frames))).toBe(sha(data.subarray(MIO4)))
    expect(await tel.download(item.id, { from: 3 })).toMatchObject({ status: 200, frames: [] })
    for (const from of [4, -1, 1.5]) expect(await tel.download(item.id, { from })).toMatchObject({ status: 400, code: 'badIndex' })
  })

  it('fichier modifié entre-temps : 409, et la liste donne la nouvelle empreinte', async () => {
    const { item } = await offer('notes.txt', Buffer.from('version 1'))
    const find = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? find(path.join(dir, e.name)) : [path.join(dir, e.name)]))
    for (const f of find(pc.home)) if (fs.statSync(f).size === 9 && fs.readFileSync(f, 'utf8') === 'version 1') fs.writeFileSync(f, 'version 2, plus longue')
    expect(await tel.download(item.id, { from: 0, tag: item.tag })).toMatchObject({ status: 409, code: 'fileChanged' })
    const now = ((await tel.call('/outbox', 'outbox')).json.items as any[]).find((i) => i.id === item.id)
    expect(now.tag).not.toBe(item.tag)
    expect(now.size).toBe(22)
    const ok = await tel.download(item.id, { from: 0, tag: now.tag })
    expect(Buffer.concat(ok.frames).toString()).toBe('version 2, plus longue')
    // un ancien client, sans empreinte, télécharge comme avant
    expect((await tel.download(item.id)).status).toBe(200)
  })

  it('fichier vide à télécharger', async () => {
    const { item } = await offer('rien.txt', Buffer.alloc(0))
    expect(item.size).toBe(0)
    expect(await tel.download(item.id)).toMatchObject({ status: 200, frames: [] })
  })
})
