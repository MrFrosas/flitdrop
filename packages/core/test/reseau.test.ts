import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { PeerClient, PeerError, _forgetMeasures, claimCode, fastestHost, linkTiming, type PeerLink } from '../src/peer.js'
import { BadNetwork, Phone, box, sha, sleep, until, type Box } from './outils.js'

// Ordinateur vers ordinateur à travers un mauvais réseau : coupures,
// redémarrage, changement d'adresse, lien lent ou figé, octets abîmés.

const MIO = 1024 * 1024
const SIZE = 50 * MIO + 321
let pc: Box
let link: PeerLink
let big: string
let bigSha: string
// assez long pour que les morceaux en route n'en soient qu'une petite part
const LONG = 260 * MIO
let long: string
let longSha: string
let nets: BadNetwork[] = []
const saved = { ...linkTiming }

const bad = async (): Promise<BadNetwork> => {
  const n = await new BadNetwork(() => pc.srv.port).open()
  nets.push(n)
  return n
}
const via = (...n: BadNetwork[]) => new PeerClient({ ...link, hosts: n.map((x) => x.host) })
const arrived = (name: string) => path.join(pc.dl, name)

beforeAll(async () => {
  pc = await box('PC Bureau')
  const { code } = (await pc.admin('/pair/new', {})).json
  link = await claimCode(`127.0.0.1:${pc.srv.port}`, String(code))
  await new PeerClient(link).hello({ name: 'Mac', platform: 'mac', hosts: ['127.0.0.1:9'], instanceId: 'instance-de-test' })
  big = path.join(pc.home, 'gros.bin')
  fs.writeFileSync(big, crypto.randomBytes(SIZE))
  bigSha = sha(big)
  long = path.join(pc.home, 'long.bin')
  fs.writeFileSync(long, crypto.randomBytes(LONG))
  longSha = sha(long)
})
afterEach(async () => {
  Object.assign(linkTiming, saved)
  _forgetMeasures()
  await Promise.all(nets.splice(0).map((n) => n.close()))
})
afterAll(() => pc.end())

describe('ordinateur vers ordinateur, réseau difficile', () => {
  it('coupure à 98 % pendant 2 s : reprend sans tout renvoyer, progression jamais en recul', async () => {
    const n = await bad()
    n.cutAt = LONG * 0.98
    n.onCut = () => {
      n.cut(true)
      setTimeout(() => n.up(), 2000)
    }
    const seen: number[] = []
    expect(await via(n).sendFile(long, 'coupe.bin', (b) => seen.push(b))).toBe('coupe.bin')
    expect(sha(arrived('coupe.bin'))).toBe(longSha)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(seen.at(-1)).toBe(LONG)
    // au pire les 6 morceaux en route sont renvoyés
    expect(n.sent).toBeLessThan(LONG + 6 * 8 * MIO + MIO)
  }, 30_000)

  it('coupures à répétition', async () => {
    const n = await bad()
    n.latencyMs = 1
    const again = () => {
      n.cut()
      if (++cuts < 4) n.cutAt = n.sent + 9 * MIO
    }
    let cuts = 0
    n.cutAt = 9 * MIO
    n.onCut = again
    await via(n).sendFile(big, 'hache.bin', () => {})
    expect(cuts).toBe(4)
    expect(sha(arrived('hache.bin'))).toBe(bigSha)
  }, 40_000)

  it('récepteur relancé en plein envoi : reprend, un seul fichier', async () => {
    const n = await bad()
    n.rate = 120 * MIO
    let restarted: Promise<void> | undefined
    await via(n).sendFile(long, 'relance.bin', (b) => {
      if (b > LONG / 2) restarted ??= pc.restart()
    })
    await restarted
    expect(restarted).toBeDefined()
    expect(sha(arrived('relance.bin'))).toBe(longSha)
    expect(fs.existsSync(arrived('relance (2).bin'))).toBe(false)
    // les morceaux en route sont perdus, et un second lot peut partir vers le
    // serveur qui s'éteint ; repartir de zéro en coûterait bien plus
    expect(n.sent).toBeLessThan(LONG + 12 * 8 * MIO)
  }, 30_000)

  it('changement d’adresse en route : continue par la nouvelle', async () => {
    const wifi = await bad()
    const cable = await bad()
    const hosts = [wifi.host]
    wifi.cutAt = 20 * MIO
    wifi.onCut = () => {
      wifi.cut(true)
      hosts.push(cable.host)
    }
    const client = new PeerClient({ ...link, hosts: [wifi.host] }, () => hosts)
    await client.sendFile(big, 'bascule.bin', () => {})
    expect(sha(arrived('bascule.bin'))).toBe(bigSha)
    expect(cable.sent).toBeGreaterThan(20 * MIO)
  }, 30_000)

  it('lien figé sans erreur (wifi perdu) : détecté, puis l’autre adresse', async () => {
    Object.assign(linkTiming, { quietMs: 800, probeMs: 500, everyMs: 200 })
    const wifi = await bad()
    const cable = await bad()
    wifi.cutAt = 20 * MIO
    wifi.onCut = () => (wifi.silent = true)
    // figé, le premier accepte encore les connexions mais ne répond plus : il
    // faut finir par essayer l'autre
    const t0 = Date.now()
    await via(wifi, cable).sendFile(big, 'fige.bin', () => {})
    expect(sha(arrived('fige.bin'))).toBe(bigSha)
    expect(Date.now() - t0).toBeLessThan(25_000)
  }, 40_000)

  it('lien lent (1 Mbit/s, 40 ms) : arrive sans être pris pour une panne', async () => {
    Object.assign(linkTiming, { quietMs: 1500, probeMs: 3000, everyMs: 300 })
    const n = await bad()
    n.rate = 125_000
    n.latencyMs = 20
    const f = path.join(pc.home, 'lent.bin')
    fs.writeFileSync(f, crypto.randomBytes(700_000))
    await via(n).sendFile(f, 'lent.bin', () => {})
    expect(sha(arrived('lent.bin'))).toBe(sha(f))
    expect(n.sent).toBeLessThan(900_000)
  }, 40_000)

  it('octet abîmé en route : le morceau est refusé et renvoyé', async () => {
    const n = await bad()
    n.damageAt = 30 * MIO
    await via(n).sendFile(big, 'sain.bin', () => {})
    expect(sha(arrived('sain.bin'))).toBe(bigSha)
    expect(n.sent).toBeGreaterThan(SIZE + 7 * MIO)
  }, 30_000)

  it('abandon puis nouvel essai plus tard : reprend où il en était', async () => {
    const n = await bad()
    n.rate = 200 * MIO
    const stop = new AbortController()
    await expect(via(n).sendFile(long, 'plus tard.bin', (b) => b > LONG * 0.6 && stop.abort(), stop.signal)).rejects.toMatchObject({ key: 'cancelled' })
    n.sent = 0
    n.rate = 0
    await via(n).sendFile(long, 'plus tard.bin', () => {})
    expect(sha(arrived('plus tard.bin'))).toBe(longSha)
    // 40 % restants, et au pire les morceaux qui étaient en route
    expect(n.sent).toBeLessThan(LONG * 0.4 + 12 * 8 * MIO)
  }, 30_000)

  it('fichier modifié pendant l’envoi : jamais un mélange', async () => {
    const f = path.join(pc.home, 'vivant.bin')
    fs.copyFileSync(big, f)
    const n = await bad()
    n.rate = 60 * MIO
    let touched = false
    const r = via(n).sendFile(f, 'vivant.bin', (b) => {
      if (b < SIZE / 2 || touched) return
      touched = true
      fs.appendFileSync(f, 'suite')
    })
    await expect(r).rejects.toMatchObject({ key: 'fileChanged' })
    expect(fs.existsSync(arrived('vivant.bin'))).toBe(false)
  }, 30_000)

  describe('plusieurs adresses (câble et wifi)', () => {
    const slowAndFast = async () => {
      const wifi = await bad()
      const cable = await bad()
      wifi.rate = 90 * MIO
      cable.rate = 250 * MIO
      return { wifi, cable }
    }

    it('la plus rapide est mesurée et gardée, pour cet envoi et le suivant', async () => {
      const { wifi, cable } = await slowAndFast()
      await via(wifi, cable).sendFile(long, 'mesure.bin', () => {})
      expect(sha(arrived('mesure.bin'))).toBe(longSha)
      expect(fastestHost(link.id)).toBe(cable.host)
      expect(cable.sent).toBeGreaterThan(wifi.sent)
      const before = wifi.sent
      await via(wifi, cable).sendFile(big, 'mesure 2.bin', () => {})
      expect(wifi.sent).toBe(before)
    }, 30_000)

    it('déjà sur la plus rapide : y reste', async () => {
      const { wifi, cable } = await slowAndFast()
      await via(cable, wifi).sendFile(long, 'reste.bin', () => {})
      expect(sha(arrived('reste.bin'))).toBe(longSha)
      expect(fastestHost(link.id)).toBe(cable.host)
      expect(cable.sent).toBeGreaterThan(LONG * 0.7)
    }, 30_000)

    it('la plus rapide disparaît ensuite : l’autre prend le relais', async () => {
      const { wifi, cable } = await slowAndFast()
      cable.cutAt = LONG * 0.5
      cable.onCut = () => cable.cut(true)
      const seen: number[] = []
      await via(wifi, cable).sendFile(long, 'relais.bin', (b) => seen.push(b))
      expect(sha(arrived('relais.bin'))).toBe(longSha)
      expect(seen).toEqual([...seen].sort((a, b) => a - b))
      expect(fastestHost(link.id)).not.toBe(cable.host)
    }, 30_000)

    it('tunnel très lent, adresse morte, autre machine : l’envoi n’en souffre pas', async () => {
      const other = await box('Un autre')
      try {
        const good = await bad()
        good.rate = 200 * MIO
        const tunnel = await bad()
        tunnel.rate = MIO
        const dead = await bad()
        dead.cut(true)
        const stranger = await new BadNetwork(() => other.srv.port).open()
        nets.push(stranger)
        // le même envoi sans piège : la référence, quelle que soit la machine
        const alone = Date.now()
        await via(good).sendFile(long, 'seul.bin', () => {})
        const ref = Date.now() - alone
        const t0 = Date.now()
        await via(good, tunnel, stranger, dead).sendFile(long, 'piege.bin', () => {})
        const took = Date.now() - t0
        expect(sha(arrived('piege.bin'))).toBe(longSha)
        expect(stranger.sent).toBeLessThan(10_000)
        expect(took).toBeLessThan(ref * 1.5 + 3000)
      } finally {
        await other.end()
      }
    }, 60_000)
  })

  it('jamais joint : dit tout de suite', async () => {
    const n = await bad()
    n.cut(true)
    const t0 = Date.now()
    await expect(via(n).sendFile(big, 'x', () => {})).rejects.toBeInstanceOf(PeerError)
    expect(Date.now() - t0).toBeLessThan(4000)
  })

  it('fichier vide', async () => {
    const f = path.join(pc.home, 'zero')
    fs.writeFileSync(f, '')
    const n = await bad()
    expect(await via(n).sendFile(f, 'zero.txt', () => {})).toBe('zero.txt')
    expect(fs.statSync(arrived('zero.txt')).size).toBe(0)
  })
})

describe('deux applications reliées', () => {
  it('500 petits fichiers, pendant que deux téléphones envoient aussi', async () => {
    const mac = await box('MacBook')
    try {
      const code = String((await pc.admin('/pair/new', {})).json.code)
      expect((await mac.admin('/peer/pair', { host: `127.0.0.1:${pc.srv.port}`, code })).status).toBe(200)
      const to = (await mac.state()).devices.find((d: any) => d.computer).id as string
      const dir = path.join(mac.home, 'photos')
      fs.mkdirSync(dir)
      const list = Array.from({ length: 500 }, (_, i) => path.join(dir, `photo ${i}.jpg`))
      for (const f of list) fs.writeFileSync(f, crypto.randomBytes(2000 + Math.floor(Math.random() * 3000)))
      const phones = [await Phone.pair(pc), await Phone.pair(pc)]
      const sending = mac.srv.addLocalFiles(list, to)
      await Promise.all(
        phones.map(async (p, k) => {
          for (let i = 0; i < 20; i++) {
            const d = crypto.randomBytes(100_000)
            const a = await p.init(`tel${k}-${i}.bin`, d.length, 60_000, {})
            expect(a.status).toBe(200)
            await Promise.all([0, 1].map((n) => p.chunk(a.transferId, n, d.subarray(n * 60_000, (n + 1) * 60_000))))
            expect((await p.finish(a.transferId)).status).toBe(200)
            expect(sha(arrived(`tel${k}-${i}.bin`))).toBe(sha(d))
          }
        })
      )
      expect(await sending).toBe(500)
      await until(() => fs.readdirSync(pc.dl).filter((f) => f.startsWith('photo ')).length === 500, 30_000, '500 fichiers')
      await sleep(100)
      for (const f of list) expect(sha(arrived(path.basename(f)))).toBe(sha(f))
    } finally {
      await mac.end()
    }
  }, 60_000)
})
