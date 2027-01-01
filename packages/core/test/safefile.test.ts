import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { loadConfig, saveConfig } from '../src/config.js'
import { DeviceStore } from '../src/pairing.js'
import { startServer } from '../src/server.js'
import { saveMultipartFiles } from '../src/uploads.js'

let home = ''
beforeEach(() => void (home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-safe-'))))
afterEach(() => fs.rmSync(home, { recursive: true, force: true }))

describe('réglages : un PC éteint pendant l’écriture n’oublie rien', () => {
  it.each(['', '{"deviceName":"PC de L'])('config.json abîmé (« %s ») : même identité au lancement suivant', (broken) => {
    const cfg = loadConfig(home)
    saveConfig(home, cfg)
    cfg.deviceName = 'PC du salon'
    saveConfig(home, cfg)
    fs.writeFileSync(path.join(home, 'config.json'), broken)
    const back = loadConfig(home)
    expect(back.instanceId).toBe(cfg.instanceId)
    expect(back.adminToken).toBe(cfg.adminToken)
  })

  it('devices.json abîmé : les téléphones restent appairés', () => {
    const s = new DeviceStore(home)
    const d = s.create('pc')
    s.activate(d.id, { name: 'iPhone', platform: 'iphone' })
    s.rename(d.id, 'iPhone de Léa')
    fs.writeFileSync(path.join(home, 'devices.json'), '')
    expect(new DeviceStore(home).get(d.id)?.status).toBe('active')
  })

  it('un téléphone retiré exprès ne revient pas par la copie de secours', () => {
    const s = new DeviceStore(home)
    const d = s.create('pc')
    s.activate(d.id, { name: 'iPhone', platform: 'iphone' })
    s.rename(d.id, 'x')
    s.revoke(d.id)
    fs.writeFileSync(path.join(home, 'devices.json'), '')
    expect(new DeviceStore(home).get(d.id)).toBeUndefined()
  })

  it('aucun fichier temporaire ne reste', () => {
    saveConfig(home, loadConfig(home))
    expect(fs.readdirSync(home).filter((f) => f.endsWith('.new'))).toEqual([])
  })
})

describe('Raccourci iPhone coupé en route', () => {
  it('ne laisse aucun fichier tronqué dans le dossier', async () => {
    const dl = path.join(home, 'dl')
    process.env.FLITDROP_DOWNLOADS = dl
    const s = new DeviceStore(home)
    const d = s.create(loadConfigSaved(home))
    s.activate(d.id, { name: 'iPhone', platform: 'iphone' })
    const srv = await startServer({ port: 0, home, disableClipboard: true })
    try {
      const sock = net.connect(srv.port, '127.0.0.1')
      sock.on('error', () => {})
      const b = 'XX'
      const head = `--${b}\r\nContent-Disposition: form-data; name="f"; filename="film.mov"\r\nContent-Type: video/quicktime\r\n\r\n`
      sock.write(
        `POST /api/shortcut/upload?t=${s.get(d.id)!.shortcutToken} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: multipart/form-data; boundary=${b}\r\nContent-Length: 5000000\r\n\r\n${head}`
      )
      sock.write(Buffer.alloc(300_000, 1))
      const files = () => (fs.existsSync(dl) ? fs.readdirSync(dl) : [])
      for (let i = 0; i < 100 && files().length === 0; i++) await new Promise((r) => setTimeout(r, 20))
      expect(files()).toEqual(['film.mov'])
      sock.destroy()
      for (let i = 0; i < 100 && files().length > 0; i++) await new Promise((r) => setTimeout(r, 20))
      expect(files()).toEqual([])
    } finally {
      await srv.close()
    }
  })

  // une écriture est encore chez le système quand la connexion tombe : elle
  // finit en erreur après coup, et cette erreur doit avoir un destinataire
  const cutWhileWriting = async (answer: (done: (e: Error | null, n: number) => void, len: number) => void, cut: boolean) => {
    const dl = path.join(home, 'coupe')
    const unhandled: unknown[] = []
    const note = (e: unknown) => void unhandled.push(e)
    process.on('unhandledRejection', note)
    let release: (() => void) | undefined
    const spy = vi.spyOn(fs, 'write').mockImplementation(((_fd: number, buf: Buffer, _o: number, len: number, _p: unknown, cb: (e: Error | null, n: number, b: Buffer) => void) => {
      release = () => answer((e, n) => cb(e, n, buf), len)
    }) as never)
    try {
      const req = Object.assign(new PassThrough(), { headers: { 'content-type': 'multipart/form-data; boundary=XX' }, complete: false })
      const result = saveMultipartFiles(req as never, dl, 1e9).then(
        () => 'gardé',
        (e: Error) => e
      )
      req.write('--XX\r\nContent-Disposition: form-data; name="f"; filename="film.mov"\r\nContent-Type: video/quicktime\r\n\r\n')
      req.write(Buffer.alloc(100_000, 1))
      while (!release) await new Promise((r) => setTimeout(r, 1))
      if (cut) req.destroy()
      await new Promise((r) => setTimeout(r, 5))
      release()
      const out = await result
      for (let i = 0; i < 100 && fs.readdirSync(dl).length > 0; i++) await new Promise((r) => setTimeout(r, 5))
      expect(fs.readdirSync(dl)).toEqual([])
      expect(unhandled).toEqual([])
      return out
    } finally {
      spy.mockRestore()
      process.off('unhandledRejection', note)
    }
  }

  it('écriture en vol au moment de la coupure : aucun rejet perdu', async () => {
    expect(await cutWhileWriting((done, len) => done(null, len), true)).toMatchObject({ message: 'envoi interrompu' })
    expect(await cutWhileWriting((done) => done(null, 1), true)).toMatchObject({ message: 'envoi interrompu' })
  })

  it('disque plein en cours de route : dit aussitôt, sans attendre la fin de l’envoi', async () => {
    expect(await cutWhileWriting((done) => done(Object.assign(new Error('plein'), { code: 'ENOSPC' }), 0), false)).toMatchObject({ code: 'ENOSPC' })
  })
})

function loadConfigSaved(h: string): string {
  const cfg = loadConfig(h)
  saveConfig(h, cfg)
  return cfg.instanceId
}
