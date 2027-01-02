import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { receptionFolder, tryFolder } from '../src/config.js'
import { startServer, type RunningServer } from '../src/server.js'

// Dossier de réception : choisi dans le sélecteur du système, jamais perdu.
let root = ''
let srv: RunningServer
let picked: string | null = null
let opened = ''
const admin = async (p: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/admin${p}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': srv.adminToken }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: r.status, json: (await r.json()) as Record<string, any> }
}
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-recep-'))
  process.env.FLITDROP_DOWNLOADS = path.join(root, 'Downloads', 'Flitdrop')
  srv = await startServer({ port: 0, home: path.join(root, 'home'), quiet: true, disableClipboard: true, pickFolder: async () => picked, openPath: (d: string) => void (opened = d) } as Parameters<typeof startServer>[0])
})
afterAll(async () => {
  await srv.close()
  delete process.env.FLITDROP_DOWNLOADS
  fs.rmSync(root, { recursive: true, force: true })
})

describe('dossier de réception', () => {
  it('un dossier plein d’autres choses donne un sous-dossier ; un dossier vide est pris tel quel', () => {
    const full = path.join(root, 'Images')
    fs.mkdirSync(full)
    fs.writeFileSync(path.join(full, 'a.jpg'), 'x')
    expect(receptionFolder(full)).toBe(path.join(full, 'Flitdrop'))
    const empty = path.join(root, 'Vide')
    fs.mkdirSync(empty)
    expect(receptionFolder(empty)).toBe(empty)
    expect(receptionFolder(path.join(root, 'Mes Flitdrop'))).toBe(path.join(root, 'Mes Flitdrop'))
    expect(receptionFolder(path.parse(root).root)).toBe(path.join(path.parse(root).root, 'Flitdrop'))
  })
  it('annuler ne change rien ; choisir est essayé puis retenu', async () => {
    const before = srv.cfg.downloadDir
    picked = null
    expect((await admin('/pick-folder', {})).json).toMatchObject({ changed: false, dir: before })
    picked = path.join(root, 'Disque')
    fs.mkdirSync(picked)
    const r = await admin('/pick-folder', {})
    expect(r.json).toMatchObject({ changed: true, dir: picked })
    expect(fs.readdirSync(picked)).toEqual([])
    await admin('/open-folder', {})
    expect(opened).toBe(picked)
  })
  it('un dossier interdit est refusé, l’ancien reste', async () => {
    const file = path.join(root, 'fichier')
    fs.writeFileSync(file, 'x')
    expect(await tryFolder(path.join(file, 'Flitdrop'))).toBe('cannotCreateFolder')
    picked = file
    const r = await admin('/pick-folder', {})
    expect(r.status).toBe(400)
    expect(srv.cfg.downloadDir).toBe(path.join(root, 'Disque'))
  })
  it('disque débranché : ailleurs en attendant, puis de retour', async () => {
    const mine = srv.cfg.downloadDir
    fs.rmSync(mine, { recursive: true })
    // un fichier à la place du dossier : impossible à recréer, comme un disque absent
    fs.writeFileSync(mine, 'x')
    await admin('/open-folder', {})
    expect(opened).toBe(path.join(root, 'Downloads', 'Flitdrop'))
    expect((await admin('/state')).json.config.lostDir).toBe(mine)
    fs.rmSync(mine)
    await admin('/open-folder', {})
    expect(opened).toBe(mine)
    expect((await admin('/state')).json.config.lostDir).toBe('')
  })
  it('dit ce que l’ordinateur supporte', async () => {
    const m = (await admin('/machine')).json
    expect(m.ram).toBeGreaterThan(1e9)
    expect(m.disk.free).toBeGreaterThan(0)
    expect(m.canPick).toBe(true)
  })
})
