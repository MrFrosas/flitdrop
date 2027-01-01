// Ce qui attend un téléphone survit à un redémarrage de l'ordinateur.
import { afterEach, beforeEach, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Phone, box, sha, until, type Box } from './outils.js'

let pc: Box
let tel: Phone
beforeEach(async () => {
  pc = await box()
  tel = await Phone.pair(pc)
})
afterEach(() => pc.end())

// la connexion gardée ouverte par Node meurt avec l'ancien serveur : une reprise
const list = async () => (await tel.call('/outbox', 'outbox').catch(() => tel.call('/outbox', 'outbox'))).json.items as { id: string; name?: string; kind: string; tag?: string }[]
const queue = () => path.join(pc.home, 'outbox')
const upload = async (name: string, data: Buffer) => {
  const f = new FormData()
  f.append('file', new Blob([data as unknown as BlobPart]), name)
  const r = await fetch(`http://127.0.0.1:${pc.srv.port}/api/admin/outbox/file`, { method: 'POST', headers: { 'x-admin-token': pc.srv.adminToken }, body: f })
  expect(r.status).toBe(200)
}

it('fichier choisi ou déposé : toujours là après un redémarrage, et le téléchargement reprend', async () => {
  const data = crypto.randomBytes(9_000_000)
  const original = path.join(pc.home, 'Été à Brest.mov')
  fs.writeFileSync(original, data)
  await pc.srv.addLocalFiles([original])
  await upload('photo.jpg', data.subarray(0, 5000))
  await pc.admin('/outbox/text', { text: 'secret copié' })
  await until(async () => (await list()).length === 3)
  const before = (await list()).find((i) => i.name === 'Été à Brest.mov')!
  const start = await tel.download(before.id)

  await pc.restart(() => {
    // rien de copié n'est écrit sur le disque
    for (const f of fs.readdirSync(queue())) expect(fs.readFileSync(path.join(queue(), f), 'latin1')).not.toContain('secret')
  })
  const after = await list()
  // le gros a déjà été pris en entier : il n'attend plus
  expect(after.map((i) => i.name)).toEqual(['photo.jpg'])
  expect(start.frames.length).toBeGreaterThan(1)
  expect(sha(Buffer.concat((await tel.download(after[0]!.id)).frames))).toBe(sha(data.subarray(0, 5000)))
})

it('redémarrage en plein téléchargement : même élément, même empreinte, la suite seulement', async () => {
  const data = crypto.randomBytes(9_000_000)
  const original = path.join(pc.home, 'gros.bin')
  fs.writeFileSync(original, data)
  await pc.srv.addLocalFiles([original])
  await until(async () => (await list()).length === 1)
  const [item] = await list()
  await pc.restart()
  expect(await list()).toEqual([item])
  const rest = await tel.download(item!.id, { from: 1, tag: item!.tag })
  expect(sha(Buffer.concat(rest.frames))).toBe(sha(data.subarray(4 * 1024 * 1024)))
})

it('fichier effacé, trop vieux ou liste abîmée : oublié sans bloquer le démarrage, dossier nettoyé', async () => {
  const original = path.join(pc.home, 'parti.bin')
  fs.writeFileSync(original, 'x')
  await pc.srv.addLocalFiles([original])
  await upload('vieux.jpg', Buffer.from('v'))
  await until(async () => (await list()).length === 2)
  const note = path.join(queue(), 'attente.json')
  await pc.restart(() => {
    fs.rmSync(path.join(queue(), 'parti.bin'))
    const l = JSON.parse(fs.readFileSync(note, 'utf8')) as { name: string; createdAt: string }[]
    for (const i of l) if (i.name === 'vieux.jpg') i.createdAt = '2026-01-01T00:00:00.000Z'
    fs.writeFileSync(note, JSON.stringify(l))
  })
  expect(await list()).toEqual([])
  expect(fs.readdirSync(queue()).filter((f) => f !== 'attente.json')).toEqual([])
  await pc.restart(() => fs.writeFileSync(note, '{abîmé'))
  expect(await list()).toEqual([])
})
