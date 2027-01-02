import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startServer, type RunningServer } from '../src/server.js'
import { cleanPeerLink, isLanHost } from '../src/peer.js'
import { crc32, zipFolder } from '../src/zip.js'

// Deux Flitdrop complets sur cette machine, reliés par le code à 6 chiffres.

interface Side {
  srv: RunningServer
  home: string
  dl: string
  clip: { text: string; image?: Buffer }
}
let root = ''
let a: Side
let b: Side

async function side(name: string): Promise<Side> {
  const home = path.join(root, name)
  const dl = path.join(home, 'dl')
  fs.mkdirSync(home, { recursive: true })
  process.env.FLITDROP_DOWNLOADS = dl
  const clip: Side['clip'] = { text: '' }
  const srv = await startServer({
    port: 0,
    home,
    quiet: true,
    manualClipboardPoll: true,
    clipboardText: { read: async () => clip.text, write: async (t: string) => void (clip.text = t) },
    writeImageToClipboard: (png: Buffer) => void (clip.image = png),
  } as Parameters<typeof startServer>[0])
  srv.cfg.deviceName = name
  return { srv, home, dl, clip }
}
/** En-tête d'un vrai PNG, puis du remplissage. */
const fakePng = (w: number, h: number, seed = 1) => {
  const b = Buffer.alloc(400, seed % 251)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(b)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  b.writeUInt32BE(seed, 40)
  return b
}
const admin = async (s: Side, p: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${s.srv.port}/api/admin${p}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': s.srv.adminToken },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: r.status, json: (await r.json()) as Record<string, any> }
}
const until = async (ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms
  while (!(await ok())) {
    if (Date.now() > end) throw new Error('délai dépassé')
    await new Promise((r) => setTimeout(r, 40))
  }
}
const peerOf = async (s: Side) => (await admin(s, '/state')).json.devices.filter((d: any) => d.computer && d.status === 'active')
const code = async (s: Side) => String((await admin(s, '/pair/new', {})).json.code)

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-peer-'))
  a = await side('MacMini')
  b = await side('PC Bureau')
})
afterAll(async () => {
  await a?.srv.close()
  await b?.srv.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('liaison entre deux ordinateurs', () => {
  it('un mauvais code ne relie rien', async () => {
    const good = (await code(b)).replace(/\D/g, '')
    const bad = good[0] === '9' ? '1' + good.slice(1) : '9' + good.slice(1)
    const r = await admin(a, '/peer/pair', { host: `127.0.0.1:${b.srv.port}`, code: bad })
    expect(r.status).toBe(404)
    expect(r.json.code).toBe('pairCodeWrong')
    expect(await peerOf(a)).toHaveLength(0)
  })

  it('un ordinateur ne se relie pas à lui-même', async () => {
    const r = await admin(a, '/peer/pair', { host: `127.0.0.1:${a.srv.port}`, code: await code(a) })
    expect(r.json.code).toBe('peerSelf')
    expect(await peerOf(a)).toHaveLength(0)
  })

  it('un seul code relie les deux sens', async () => {
    const r = await admin(a, '/peer/pair', { host: `127.0.0.1:${b.srv.port}`, code: await code(b) })
    expect(r.json).toMatchObject({ ok: true, name: 'PC Bureau' })
    expect(await peerOf(b)).toMatchObject([{ name: 'MacMini' }])
    expect(a.srv.sendTargets()).toMatchObject([{ name: 'PC Bureau', computer: true }])
  })

  it('la clé de l’autre ordinateur ne sort jamais vers la page', async () => {
    expect(JSON.stringify((await admin(a, '/state')).json.devices)).not.toMatch(/keyB64|"link"/)
  })

  it('un fichier de plusieurs morceaux arrive identique, dans les deux sens', async () => {
    const data = randomBytes(20 * 1024 * 1024 + 17)
    const src = path.join(root, 'gros fichier é.bin')
    fs.writeFileSync(src, data)
    for (const [from, to] of [[a, b], [b, a]] as const) {
      const [p] = await peerOf(from)
      expect(await from.srv.addLocalFiles([src], p.id)).toBe(1)
      const dest = path.join(to.dl, 'gros fichier é.bin')
      await until(() => fs.existsSync(dest))
      expect(fs.readFileSync(dest).equals(data)).toBe(true)
      await until(async () => (await admin(from, '/state')).json.history[0].status === 'ok')
    }
    // l'original n'a pas bougé
    expect(fs.existsSync(src)).toBe(true)
  })

  it('un dossier arrive ouvert, et son .zip reste lisible ailleurs', async () => {
    const dir = path.join(root, 'Mes photos')
    fs.mkdirSync(path.join(dir, 'été'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'a.txt'), 'bonjour')
    fs.writeFileSync(path.join(dir, 'été', 'vide.txt'), '')
    fs.writeFileSync(path.join(dir, 'été', 'b.bin'), randomBytes(300_000))
    const [p] = await peerOf(a)
    expect(await a.srv.addLocalFiles([dir], p.id)).toBe(1)
    const got = path.join(b.dl, 'Mes photos')
    await until(async () => (await admin(b, '/state')).json.history[0].path === got)
    expect(fs.readFileSync(path.join(got, 'été', 'b.bin')).equals(fs.readFileSync(path.join(dir, 'été', 'b.bin')))).toBe(true)
    expect(fs.existsSync(path.join(b.dl, 'Mes photos.zip'))).toBe(false)
    // le même .zip, celui des téléphones, se lit avec un autre logiciel
    const zip = path.join(root, 'lisible.zip')
    await zipFolder(dir, zip)
    const out = path.join(root, 'sorti')
    fs.mkdirSync(out)
    execFileSync('python3', ['-I', '-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])', zip, out])
    expect(fs.readFileSync(path.join(out, 'Mes photos', 'été', 'b.bin')).equals(fs.readFileSync(path.join(dir, 'été', 'b.bin')))).toBe(true)
    // le .zip de passage est retiré du dossier de travail
    await until(() => !fs.readdirSync(path.join(a.home, 'outbox')).some((f) => f.endsWith('.zip')))
  })

  it('un texte va dans le presse-papiers de l’autre', async () => {
    const [p] = await peerOf(a)
    expect((await admin(a, '/outbox/text', { text: 'salut le PC', to: p.id })).json.sent).toBe(1)
    expect(b.clip.text).toBe('salut le PC')
  })

  it('copie automatique : d’office entre ordinateurs reliés, sauf coupée, et sans écho', async () => {
    const [p] = await peerOf(a)
    expect(p.clipShare).toBe(true)
    await admin(a, `/device/${p.id}/clipshare`, { enabled: false })
    await admin(a, '/config', { clipboardAutoPush: true })
    a.srv.cfg.clipboardAutoPush = true
    b.srv.cfg.clipboardAutoPush = true
    a.clip.text = 'secret du Mac'
    await a.srv.pollClipboard()
    await new Promise((r) => setTimeout(r, 300))
    expect(b.clip.text).toBe('salut le PC')
    await admin(a, `/device/${p.id}/clipshare`, { enabled: true })
    const [q] = await peerOf(b)
    await admin(b, `/device/${q.id}/clipshare`, { enabled: true })
    a.clip.text = 'mail réécrit\nligne 2'
    await a.srv.pollClipboard()
    await until(() => b.clip.text === 'mail réécrit\nligne 2')
    b.clip.text = 'mail réécrit\r\nligne 2'
    expect(await b.srv.pollClipboard()).toBe(false)
  })

  it('une image copiée se colle sur l’autre, sans revenir', async () => {
    const [p] = await peerOf(a)
    // bonjour : chacun apprend que l'autre sait recevoir une image
    await admin(a, `/device/${p.id}/clipshare`, { enabled: true })
    const png = fakePng(64, 48)
    await until(async () => {
      a.srv.addClipboardImage(fakePng(64, 48, Math.floor(Math.random() * 1e6)), '', 64, 48)
      await new Promise((r) => setTimeout(r, 60))
      return !!b.clip.image
    })
    b.clip.image = undefined
    a.srv.addClipboardImage(png, 'data:image/jpeg;base64,/9j/AAAA', 64, 48)
    await until(() => !!b.clip.image)
    expect(b.clip.image!.equals(png)).toBe(true)
    // le système de B rend l'image réencodée : elle ne repart pas vers A
    a.clip.image = undefined
    b.srv.addClipboardImage(fakePng(64, 48, 99), '', 64, 48)
    await new Promise((r) => setTimeout(r, 250))
    expect(a.clip.image).toBeUndefined()
    // une vraie nouvelle copie sur B, elle, part
    await until(async () => {
      b.srv.addClipboardImage(fakePng(65, 48, Math.floor(Math.random() * 1e6)), '', 65, 48)
      await new Promise((r) => setTimeout(r, 60))
      return !!a.clip.image
    })
  })

  it('destinataire inconnu : rien ne part, et surtout pas ailleurs', async () => {
    const before = (await admin(b, '/state')).json.history.length
    const f = path.join(root, 'prive.txt')
    fs.writeFileSync(f, 'x')
    expect(await a.srv.addLocalFiles([f], 'appareil-retire')).toBe(0)
    expect((await admin(b, '/state')).json.history.length).toBe(before)
  })

  it('l’autre est éteint : l’envoi attend, puis part à son retour', async () => {
    const [p] = await peerOf(a)
    const port = b.srv.port
    await b.srv.close()
    const f = path.join(root, 'en attente.txt')
    fs.writeFileSync(f, 'patience')
    await a.srv.addLocalFiles([f], p.id)
    await until(async () => (await admin(a, '/state')).json.history[0].error === 'waiting')
    process.env.FLITDROP_DOWNLOADS = b.dl
    b.srv = await startServer({ port, home: b.home, quiet: true, disableClipboard: true })
    await until(() => fs.existsSync(path.join(b.dl, 'en attente.txt')), 25_000)
  }, 40_000)

  it('relier à nouveau ne crée pas de doublon', async () => {
    await admin(a, '/peer/pair', { host: `127.0.0.1:${b.srv.port}`, code: await code(b) })
    expect(await peerOf(a)).toHaveLength(1)
    expect(await peerOf(b)).toHaveLength(1)
  })

  it('retirer d’un côté retire des deux', async () => {
    const [p] = await peerOf(a)
    await admin(a, `/device/${p.id}/revoke`, {})
    await until(async () => (await peerOf(b)).length === 0)
  })
})

describe('garde-fous', () => {
  it('seulement des adresses du réseau local', () => {
    for (const h of ['192.168.1.20:47777', '10.0.0.4:47777', '172.16.0.1:80', 'mac-mini.local:47777']) expect(isLanHost(h)).toBe(true)
    for (const h of ['8.8.8.8:80', 'example.com:80', '172.32.0.1:80', '192.168.1.20', '192.168.1.999:80', 'a@b:80', '169.254.1.1:0']) expect(isLanHost(h)).toBe(false)
  })
  it('un appairage forgé est refusé', () => {
    const ok = { id: 'abcdef12', keyB64: 'A'.repeat(43), instanceId: 'instance1', hosts: ['192.168.1.2:47777'] }
    expect(cleanPeerLink(ok)).toEqual(ok)
    expect(cleanPeerLink({ ...ok, hosts: ['evil.com:80'] })).toBeNull()
    expect(cleanPeerLink({ ...ok, keyB64: 'x' })).toBeNull()
    expect(cleanPeerLink('x')).toBeNull()
  })
  it('somme de contrôle connue, et dossier vide refusé', async () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926)
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-vide-'))
    await expect(zipFolder(d, d + '.zip')).rejects.toThrow('folderEmpty')
    fs.rmSync(d, { recursive: true })
    fs.rmSync(d + '.zip', { force: true })
  })
})
