import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type os from 'node:os'

// Découverte : une annonce par vraie carte, jamais par le tunnel du VPN, et un
// nouveau départ quand les cartes changent. Sans réseau : Bonjour est simulé.

const net = vi.hoisted(() => ({ cards: {} as Record<string, unknown[]>, made: [] as any[], askers: [] as any[] }))
vi.mock('node:os', async (load) => {
  const real = await load<{ default: typeof os }>()
  return { ...real, default: { ...real.default, networkInterfaces: () => net.cards } }
})
vi.mock('node:dgram', () => ({ default: { createSocket: () => Object.assign(new EventEmitter(), { bind() {} }) } }))
vi.mock('bonjour-service', () => ({
  Bonjour: class {
    opts: any
    browser = Object.assign(new EventEmitter(), { asked: 0, update() { this.asked++ } })
    server = { mdns: Object.assign(new EventEmitter(), { sent: [] as any[], respond(res: any, to: any) { this.sent.push([res, to]) } }), respondToQuery(this: any, q: any) { this.mdns.respond('réponse à ' + q, undefined) } }
    published: any[] = []
    destroyed = false
    constructor(opts: any) {
      this.opts = opts
      if (opts.socket) net.askers.push(this)
      else net.made.push(this)
    }
    publish(s: any) { this.published.push(s) }
    find() { return this.browser }
    unpublishAll(cb: () => void) { cb() }
    destroy() { this.destroyed = true }
  },
}))
import { Discovery, instanceTag } from '../src/discovery.js'

const card = (address: string, mac = '11:22:33:44:55:66', netmask = '255.255.255.0') => [{ address, family: 'IPv4', internal: false, mac, netmask }]
// les noms existent sur tous les systèmes : reconnus à leur masque ou à leur nom
const VPN = { NordLynx: card('10.5.0.2', '00:00:00:00:00:00', '255.255.0.0') }
const fresh = () => new Discovery(() => ({ name: 'Mon PC', port: 47000, instanceId: 'moi-moi-moi', platform: 'windows' }), () => {})
const other = (addresses: string[], from: string, port = 47777) => ({ name: 'Mac', port, addresses, referer: { address: from }, txt: { i: instanceTag('instance-du-mac'), n: 'Mac mini', p: 'mac' } })

beforeEach(() => {
  net.made = []
  net.askers = []
  net.cards = { ...VPN, Ethernet: card('192.168.1.50'), 'Wi-Fi': card('192.168.1.60') }
})

describe('découverte des ordinateurs', () => {
  it('sous VPN : une annonce par vraie carte, aucune par le tunnel', () => {
    const d = fresh()
    d.start()
    expect(net.made.map((b) => b.opts.interface).sort()).toEqual(['192.168.1.50', '192.168.1.60'])
    // écoute partout, sinon les réponses multicast se perdent sur Mac et Linux
    expect(net.made.every((b) => b.opts.bind === '0.0.0.0')).toBe(true)
    // sinon les deux cartes se prennent pour un doublon et se taisent
    expect(net.made.every((b) => b.published[0].probe === false)).toBe(true)
    d.refresh()
    expect([...net.made, ...net.askers].every((b) => b.browser.asked === 1)).toBe(true)
    expect(net.askers).toHaveLength(2)
    d.stop()
    expect([...net.made, ...net.askers].every((b) => b.destroyed)).toBe(true)
  })

  it('pare-feu : une question venue d’un port à elle reçoit une réponse directe', () => {
    fresh().start()
    const { mdns } = net.made[0].server
    mdns.emit('query', 'a', { address: '192.168.1.9', port: 5353 })
    expect(mdns.sent).toEqual([])
    mdns.emit('query', 'b', { address: '192.168.1.9', port: 61000 })
    expect(mdns.sent).toEqual([['réponse à b', { address: '192.168.1.9', port: 61000 }]])
    // et une réponse directe suffit pour voir l'autre
    const d = fresh()
    d.start()
    net.askers.at(-1).browser.emit('up', other(['192.168.1.210'], '192.168.1.210'))
    expect(d.list()).toHaveLength(1)
  })

  it('rien ne change : pas de redémarrage ; carte nouvelle : on repart', () => {
    const d = fresh()
    d.start()
    d.start()
    expect(net.made).toHaveLength(2)
    net.cards = { ...VPN, 'Wi-Fi': card('10.0.0.7') }
    d.start()
    expect(net.made.map((b) => b.destroyed)).toEqual([true, true, false])
    expect(net.made[2].opts.interface).toBe('10.0.0.7')
  })

  it('vu par les deux cartes : toutes ses adresses, celle qui répond en tête', () => {
    const d = fresh()
    d.start()
    net.made[0].browser.emit('up', other(['10.5.0.9', '192.168.1.210'], '192.168.1.210'))
    net.made[1].browser.emit('up', other(['10.5.0.9', '192.168.1.210', '192.168.1.101'], '192.168.1.101'))
    expect(d.list()).toHaveLength(1)
    expect(d.hostsOf('instance-du-mac')).toEqual(['192.168.1.210:47777', '10.5.0.9:47777', '192.168.1.101:47777'])
    // relancé sur un autre port : les anciennes adresses ne valent plus rien
    net.made[0].browser.emit('srv-update', other(['192.168.1.210'], '192.168.1.210', 50000))
    expect(d.hostsOf('instance-du-mac')).toEqual(['192.168.1.210:50000'])
  })

  it('port mDNS pris sur une carte : pas de plantage, l’autre continue', () => {
    const d = fresh()
    d.start()
    net.made[0].server.mdns.emit('error', new Error('EADDRINUSE'))
    expect(net.made[0].destroyed).toBe(true)
    expect(d.running).toBe(true)
    d.stop()
    expect(d.running).toBe(false)
  })

  it('aucune carte reconnue : le choix du système, comme avant', () => {
    net.cards = {}
    fresh().start()
    expect(net.made).toHaveLength(1)
    expect(net.made[0].opts).toEqual({})
  })
})
