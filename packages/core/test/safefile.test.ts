import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { loadConfig, saveConfig } from '../src/config.js'
import { DeviceStore } from '../src/pairing.js'
import { startServer } from '../src/server.js'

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
})

function loadConfigSaved(h: string): string {
  const cfg = loadConfig(h)
  saveConfig(h, cfg)
  return cfg.instanceId
}
