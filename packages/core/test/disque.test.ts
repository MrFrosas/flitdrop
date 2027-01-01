import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TransferManager, toRanges } from '../src/transfers.js'
import { History } from '../src/history.js'
import { Hub } from '../src/events.js'
import { seal, newKey } from '../src/crypto.js'
import type { Config } from '../src/config.js'
import type { Device } from '../src/pairing.js'

// Disque plein (simulé), ménage des transferts en pause et délais, sans serveur.

const disk = vi.hoisted(() => ({ full: 0 }))
vi.mock('../src/sealpool.js', async (load) => {
  const real = await load<typeof import('../src/sealpool.js')>()
  return {
    ...real,
    openToFile: (...a: Parameters<typeof real.openToFile>) =>
      disk.full-- > 0 ? Promise.reject(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })) : real.openToFile(...a),
  }
})

const GO = 1e9
const CS = 1000
const k = newKey()
let root = ''
let n = 0
const dev = (id: string) => ({ id, name: id }) as Device

function manager(dl = path.join(root, `dl${++n}`), known: (id: string) => boolean = () => true) {
  const home = path.join(dl, '..', 'home' + n)
  fs.mkdirSync(home, { recursive: true })
  const events: { type: string; data: any }[] = []
  const hub = { broadcast: (type: string, data: unknown) => void events.push({ type, data }) } as unknown as Hub
  const history = new History(home)
  const tm = new TransferManager(() => ({ downloadDir: dl, maxFileMB: 100_000 }) as Config, history, hub)
  tm.deviceKnown = known
  const space = { free: 500 * GO, total: 1000 * GO }
  tm.diskSpace = async () => space
  const begin = async (id: string, resume: string, size = CS * 4) => tm.init(dev(id), { name: resume + '.bin', size, chunks: Math.ceil(size / CS), chunkSize: CS, resume: resume.padEnd(16, '_') } as never)
  const put = (tid: string, i: number) => tm.receive(tm.get(tid)!, i, new Uint8Array(seal(k, crypto.randomBytes(CS), 'a')), [k], 'a')
  return { tm, dl, history, events, space, begin, put, parts: () => fs.readdirSync(path.join(dl, '.tmp')).filter((f) => f.endsWith('.part')) }
}
/** Ce transfert n'a plus rien reçu depuis `ms`. */
const age = (tm: TransferManager, tid: string, ms: number) => void (tm.get(tid)!.lastActivity = Date.now() - ms)
const sweep = (tm: TransferManager) => (tm as unknown as { sweep(): Promise<void> }).sweep()

beforeAll(() => void (root = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-dsk-'))))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
beforeEach(() => void (disk.full = 0))

describe('disque plein', () => {
  it('rien à libérer : dit clairement, morceaux effacés', async () => {
    const m = manager()
    const { id } = await m.begin('a', 'plein')
    await m.put(id, 0)
    disk.full = 1
    await expect(m.put(id, 1)).rejects.toMatchObject({ code: 500, key: 'diskFull' })
    expect(m.tm.get(id)).toBeUndefined()
    expect(m.parts()).toEqual([])
    expect(m.history.list(10)[0]).toMatchObject({ status: 'error', error: 'diskFull' })
    expect(m.events.at(-1)).toMatchObject({ type: 'transfer-error', data: { code: 'diskFull' } })
    await m.tm.closeAll()
  })

  it('un transfert en pause laisse sa place à celui qui avance', async () => {
    const m = manager()
    const old = await m.begin('a', 'ancien')
    await m.put(old.id, 0)
    age(m.tm, old.id, 60_000)
    const cur = await m.begin('a', 'courant')
    await m.put(cur.id, 0)
    m.space.free = 0
    disk.full = 1
    await expect(m.put(cur.id, 1)).rejects.toMatchObject({ code: 503 })
    expect(m.tm.get(old.id)).toBeUndefined()
    expect(await m.put(cur.id, 1)).toBe(0)
    await m.tm.closeAll()
  })

  it('sous 5 Go libres, le plus ancien en pause part le premier', async () => {
    const m = manager()
    const ids: string[] = []
    for (const [i, name] of ['un', 'deux', 'trois'].entries()) {
      const { id } = await m.begin('a', name)
      await m.put(id, 0)
      age(m.tm, id, (3 - i) * 60_000)
      ids.push(id)
    }
    m.space.free = 5 * GO - CS - 1
    await sweep(m.tm)
    // il manque un octet après le premier : le deuxième part aussi
    expect(ids.map((id) => !!m.tm.get(id))).toEqual([false, false, true])
    await m.tm.closeAll()
  })

  it.skipIf(process.platform === 'darwin')('fichier plus gros que la place libre : refusé au début', async () => {
    const m = manager()
    m.space.free = 1000
    await expect(m.begin('a', 'enorme')).rejects.toMatchObject({ key: 'diskFull' })
    await m.tm.closeAll()
  })
})

describe('transferts en pause', () => {
  it('30 min sans nouvelles : plus « en cours », morceaux gardés, puis repris', async () => {
    const m = manager()
    const { id } = await m.begin('a', 'veille')
    await m.put(id, 0)
    age(m.tm, id, 31 * 60_000)
    expect(m.tm.activeCount()).toBe(0)
    await sweep(m.tm)
    expect(m.history.list(5)[0]).toMatchObject({ status: 'error', error: 'paused' })
    expect(m.parts()).toHaveLength(1)
    expect(await m.begin('a', 'veille')).toEqual({ id, have: [0], resumed: true })
    expect(m.history.list(5)[0]!.status).toBe('progress')
    expect(m.history.list(5)).toHaveLength(1)
    for (const i of [1, 2, 3]) await m.put(id, i)
    expect(path.basename(await m.tm.finish(m.tm.get(id)!))).toBe('veille.bin')
    await m.tm.closeAll()
  })

  it('3 jours sans nouvelles : effacé, en marche comme au démarrage', async () => {
    const m = manager()
    const a = await m.begin('a', 'vieux')
    const b = await m.begin('a', 'vieux aussi')
    for (const x of [a, b]) await m.put(x.id, 0)
    age(m.tm, a.id, 73 * 3_600_000)
    await sweep(m.tm)
    expect(m.parts()).toEqual([`${b.id}.part`])
    age(m.tm, b.id, 73 * 3_600_000)
    await m.tm.closeAll()
    const again = manager(m.dl)
    await again.tm.ready
    expect(again.tm.get(b.id)).toBeUndefined()
    await again.tm.closeAll()
  })

  it('appareil inconnu au redémarrage : pas repris', async () => {
    const m = manager()
    const a = await m.begin('a', 'perdu')
    await m.put(a.id, 0)
    await m.tm.closeAll()
    expect(m.parts()).toHaveLength(1)
    const again = manager(m.dl, () => false)
    await again.tm.ready
    expect(again.tm.get(a.id)).toBeUndefined()
    await again.tm.closeAll()
  })

  it('le même téléphone appairé de nouveau retrouve ses envois', async () => {
    const m = manager()
    const a = await m.begin('vieil-id', 'suite')
    await m.put(a.id, 2)
    m.tm.adopt(['vieil-id'], 'nouvel-id')
    expect(await m.begin('nouvel-id', 'suite')).toEqual({ id: a.id, have: [2], resumed: true })
    await m.tm.closeAll()
  })

  it('au repos, aucune minuterie', async () => {
    const m = manager()
    const a = await m.begin('a', 'calme')
    for (const i of [0, 1, 2, 3]) await m.put(a.id, i)
    await m.tm.finish(m.tm.get(a.id)!)
    const inner = m.tm as unknown as { scheduleSweep(): void; sweepTimer: unknown; sweep(): Promise<void> }
    clearTimeout(inner.sweepTimer as never)
    inner.sweepTimer = null
    inner.scheduleSweep()
    expect(inner.sweepTimer).toBeNull()
    await m.tm.closeAll()
  })

  it('liste des morceaux en intervalles', () => {
    expect(toRanges([5, 1, 2, 3, 9, 10])).toEqual([[1, 3], [5, 5], [9, 10]])
    expect(toRanges([])).toEqual([])
  })
})
