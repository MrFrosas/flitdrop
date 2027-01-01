// Dossier envoyé entre ordinateurs : il arrive ouvert, et un .zip piégé ne
// peut rien écrire hors du dossier de réception.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unzipFolder, zipFolder } from '../src/zip.js'

let root = ''
let dl = ''
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-dossier-'))
  dl = path.join(root, 'dl')
  fs.mkdirSync(dl)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

async function packed(files: Record<string, string | Buffer>, name = 'Été 2026'): Promise<string> {
  for (const [f, c] of Object.entries(files)) {
    const p = path.join(root, name, f)
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, c)
  }
  const zip = path.join(root, 'z.zip')
  await zipFolder(path.join(root, name), zip)
  return zip
}
/** Remplace un nom par un autre de même longueur, partout dans le .zip. */
function forge(zip: string, from: string, to: string) {
  const b = fs.readFileSync(zip)
  const a = Buffer.from(from)
  expect(a.length).toBe(Buffer.byteLength(to))
  for (let i = b.indexOf(a); i >= 0; i = b.indexOf(a, i + 1)) b.write(to, i)
  fs.writeFileSync(zip, b)
}

describe('dossier reçu', () => {
  it('sous-dossiers, accents, fichier vide, fichier caché, date', async () => {
    const big = Buffer.alloc(3_000_000, 7)
    const zip = await packed({ 'plage/île.jpg': big, 'vide.txt': '', '.gitignore': 'x', 'a/b/c.txt': 'abc' })
    const when = new Date(2026, 6, 14, 10, 20, 30)
    fs.utimesSync(path.join(root, 'Été 2026', 'a/b/c.txt'), when, when)
    await zipFolder(path.join(root, 'Été 2026'), zip)
    const r = await unzipFolder(zip, dl)
    expect(r.path).toBe(path.join(dl, 'Été 2026'))
    expect(fs.readFileSync(path.join(r.path, 'plage/île.jpg')).equals(big)).toBe(true)
    expect(fs.statSync(path.join(r.path, 'vide.txt')).size).toBe(0)
    expect(fs.readFileSync(path.join(r.path, '.gitignore'), 'utf8')).toBe('x')
    expect(fs.statSync(path.join(r.path, 'a/b/c.txt')).mtime.getTime()).toBe(when.getTime())
    expect(r.files).toHaveLength(4)
  })
  it('même nom déjà là : un nouveau dossier, l’ancien intact', async () => {
    const zip = await packed({ 'a.txt': 'neuf' })
    fs.mkdirSync(path.join(dl, 'Été 2026'))
    fs.writeFileSync(path.join(dl, 'Été 2026', 'a.txt'), 'ancien')
    const r = await unzipFolder(zip, dl)
    expect(path.basename(r.path)).toBe('Été 2026 (2)')
    expect(fs.readFileSync(path.join(dl, 'Été 2026', 'a.txt'), 'utf8')).toBe('ancien')
  })
  it.skipIf(process.platform === 'win32')('un script reste exécutable', async () => {
    const zip = await packed({ 'lance.sh': '#!/bin/sh' })
    fs.chmodSync(path.join(root, 'Été 2026', 'lance.sh'), 0o755)
    await zipFolder(path.join(root, 'Été 2026'), zip)
    const r = await unzipFolder(zip, dl)
    expect(fs.statSync(path.join(r.path, 'lance.sh')).mode & 0o100).toBe(0o100)
  })
  it('chemin qui sort du dossier, autre racine, contenu abîmé : rien ne reste', async () => {
    const all: [string, string][] = [
      ['dos/ab/f.txt', 'dos/../f.txt'],
      ['dos/ab/f.txt', '///ab//f.txt'],
      ['CONTENU', 'contenu'],
    ]
    for (const [from, to] of all) {
      const zip = await packed({ 'ab/f.txt': 'CONTENU', 'g.txt': 'g' }, 'dos')
      forge(zip, from, to)
      await expect(unzipFolder(zip, dl)).rejects.toThrow()
      expect(fs.readdirSync(dl)).toEqual([])
    }
    expect(fs.existsSync(path.join(root, 'f.txt'))).toBe(false)
  })
  it('antislash de Windows : reste dans le dossier', async () => {
    const zip = await packed({ 'aa__bb.txt': 'x' }, 'dos')
    forge(zip, 'aa__bb.txt', '..\\..\\b.tx')
    const r = await unzipFolder(zip, dl)
    expect(r.files.every((f) => path.resolve(f).startsWith(r.path + path.sep))).toBe(true)
    expect(fs.readdirSync(dl)).toEqual(['dos'])
  })
  it('deux noms devenus identiques : refusé', async () => {
    const zip = await packed({ 'a1.txt': '1', 'a2.txt': '2' }, 'dos')
    forge(zip, 'a2.txt', 'a1.txt')
    await expect(unzipFolder(zip, dl)).rejects.toThrow()
    expect(fs.readdirSync(dl)).toEqual([])
  })
  it('pas un .zip', async () => {
    const f = path.join(root, 'faux.zip')
    fs.writeFileSync(f, Buffer.alloc(500, 1))
    await expect(unzipFolder(f, dl)).rejects.toThrow('badFolder')
  })
})
