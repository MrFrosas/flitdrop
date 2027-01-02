import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { _setAeadEngine, newKey, open, seal } from '../src/crypto.js'
import { openToFile, poolEngine, sealFromFile, stopSealPool } from '../src/sealpool.js'

// Chiffrement hors du fil principal : mêmes octets que crypto.ts, quel que
// soit le moteur, et rien d'écrit si le morceau est faux.

let dir = ''
let fd = -1
const data = crypto.randomBytes(2_000_003)
const key = newKey()
const own = (b: Uint8Array) => new Uint8Array(b)

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-pool-'))
  fs.writeFileSync(path.join(dir, 'f'), data)
  fd = fs.openSync(path.join(dir, 'f'), 'r+')
})
afterAll(() => {
  stopSealPool()
  _setAeadEngine(null)
  fs.closeSync(fd)
  fs.rmSync(dir, { recursive: true, force: true })
})

// absent de Node 22, présent dans Electron et dans les Node récents
const hasWebChaCha = await (crypto.webcrypto.subtle.importKey as (...a: unknown[]) => Promise<unknown>)('raw-secret', new Uint8Array(32), { name: 'ChaCha20-Poly1305' }, false, ['encrypt']).then(
  () => true,
  () => false
)

for (const engine of ['auto', 'webcrypto', 'wasm', 'noble'] as const)
  describe(`moteur ${engine}`, () => {
    // webcrypto n'existe que dans les fils : demandé par l'environnement
    beforeAll(() => {
      _setAeadEngine(engine === 'auto' || engine === 'webcrypto' ? null : engine)
      if (engine === 'webcrypto') process.env.FLITDROP_AEAD = engine
    })
    afterAll(() => void delete process.env.FLITDROP_AEAD)

    it('chiffre comme crypto.ts, petit ou gros', async () => {
      for (const [pos, len] of [[0, 2_000_003], [7, 1_000_000], [100, 50], [2_000_003, 0]] as const) {
        const sealed = Buffer.concat(await sealFromFile(fd, pos, len, key, 'x'))
        expect(Buffer.from(open(key, sealed, 'x')).equals(data.subarray(pos, pos + len))).toBe(true)
      }
      if (engine === 'wasm' || (engine === 'webcrypto' && hasWebChaCha)) expect(poolEngine()).toBe(engine)
    })

    it('déchiffre à sa place, avec la bonne clé ; rien d’écrit sinon', async () => {
      const out = path.join(dir, 'out-' + engine)
      const o = fs.openSync(out, 'w+')
      for (const size of [1_000_001, 300]) {
        const plain = data.subarray(0, size)
        fs.ftruncateSync(o, 0)
        const bad = own(seal(key, plain, 'x'))
        bad[size >> 1]! ^= 1
        expect(await openToFile(o, 10, bad, [key], 'x')).toBe(-1)
        expect(await openToFile(o, 10, own(seal(key, plain, 'x')), [key], 'autre')).toBe(-1)
        expect(await openToFile(o, 10, new Uint8Array(12), [key], 'x')).toBe(-1)
        expect(fs.fstatSync(o).size).toBe(0)
        expect(await openToFile(o, 10, own(seal(key, plain, 'x')), [newKey(), key], 'x')).toBe(1)
        expect(fs.readFileSync(out).subarray(10).equals(plain)).toBe(true)
      }
      fs.closeSync(o)
    })

    it('fichier plus court que prévu, disque en erreur : dit, et le suivant marche', async () => {
      await expect(sealFromFile(fd, 0, data.length + 1, key, 'x')).rejects.toMatchObject({ code: 'SHORT_READ' })
      const ro = fs.openSync(path.join(dir, 'f'), 'r')
      await expect(openToFile(ro, 0, own(seal(key, data, 'x')), [key], 'x')).rejects.toMatchObject({ code: 'EBADF' })
      fs.closeSync(ro)
      expect((await sealFromFile(fd, 0, 1_000_000, key, 'x')).reduce((n, p) => n + p.length, 0)).toBe(1_000_040)
    })
  })

it('arrêté avec des fils déjà prêts : rien ne reste en file pour toujours', async () => {
  _setAeadEngine(null)
  // assez de travail pour que tous les fils soient nés et prêts
  await Promise.all(Array.from({ length: 40 }, () => sealFromFile(fd, 0, 1_000_000, key, 'x')))
  const jobs = Array.from({ length: 12 }, () => sealFromFile(fd, 0, 1_000_000, key, 'x').then(() => 'ok', () => 'non'))
  stopSealPool()
  expect((await Promise.all(jobs)).every((x) => x === 'ok' || x === 'non')).toBe(true)
  expect((await sealFromFile(fd, 0, 1_000_000, key, 'x')).length).toBeGreaterThan(0)
}, 5_000)

it('arrêté en plein travail : les morceaux en cours aboutissent ou échouent, jamais de blocage', async () => {
  _setAeadEngine(null)
  const jobs = Array.from({ length: 12 }, () => sealFromFile(fd, 0, 1_000_000, key, 'x').then(() => 'ok', () => 'non'))
  await new Promise((r) => setTimeout(r, 5))
  stopSealPool()
  expect((await Promise.all(jobs)).every((x) => x === 'ok' || x === 'non')).toBe(true)
  expect((await sealFromFile(fd, 0, 1_000_000, key, 'x')).length).toBeGreaterThan(0)
}, 15_000)
