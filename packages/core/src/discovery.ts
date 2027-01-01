// Ordinateurs Flitdrop du même réseau, trouvés tout seuls (mDNS, le « Bonjour »
// d'Apple, service _flitdrop._tcp) : pour ajouter un autre ordinateur sans
// taper d'adresse, et le retrouver quand son adresse change.
//
// Discret : rien n'est annoncé ni cherché tant que personne n'ajoute
// d'appareil et qu'aucun ordinateur n'est relié (sur un wifi public, le nom du
// PC n'est donc pas visible). L'annonce porte le nom du PC, son système et une
// empreinte de son identité, jamais l'identité elle-même ni une clé.
//
// Une annonce par vraie carte (wifi, câble). Sans ça, tout part par la carte
// « par défaut » du système : sous VPN c'est le tunnel, et l'ordinateur ne
// voyait personne sur son propre réseau.
//
// Chaque question part aussi d'un port à elle, et l'autre y répond directement
// (« legacy unicast », RFC 6762 6.7) : le pare-feu de Windows jette les
// réponses envoyées à tout le réseau, mais laisse entrer celle-là.
import dgram from 'node:dgram'
import { createHash } from 'node:crypto'
import { Bonjour, type Browser, type Service } from 'bonjour-service'
import { cardIPv4s } from './util.js'

export const SERVICE_TYPE = 'flitdrop'

export interface Nearby {
  /** empreinte de l'identité du PC (instanceTag) */
  tag: string
  name: string
  platform: string
  hosts: string[]
}

export const instanceTag = (instanceId: string): string => createHash('sha256').update(`flitdrop-nearby|${instanceId}`).digest('hex').slice(0, 16)

const IPV4 = /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./

/** Ce qu'on utilise à l'intérieur de bonjour-service, sans type public. */
interface Inner {
  server?: {
    mdns?: NodeJS.EventEmitter & { respond: (res: unknown, to: unknown, cb?: () => void) => void }
    respondToQuery: (q: unknown) => void
  }
}

// au-delà, ce sont des machines virtuelles mal reconnues
const MAX_CARDS = 4

export class Discovery {
  private cards: { bonjour: Bonjour; browsers: Browser[]; asker?: Bonjour }[] = []
  /** adresses des cartes au dernier démarrage ; null : arrêté */
  private on: string | null = null
  private found = new Map<string, Nearby>()
  private starting = false

  constructor(private me: () => { name: string; port: number; instanceId: string; platform: string }, private onChange: () => void) {}

  get running(): boolean {
    return this.on !== null
  }

  /** Annonce et recherche sur chaque carte. Déjà en marche : rien, sauf si
   *  les cartes ont changé (wifi rejoint, câble branché, VPN coupé). */
  start(): void {
    const ips = cardIPv4s().slice(0, MAX_CARDS)
    const key = ips.join()
    if (this.starting || this.on === key) return
    if (this.on !== null) this.stop()
    this.starting = true
    this.on = key
    // aucune carte reconnue : celle que choisit le système, comme avant
    for (const ip of ips.length > 0 ? ips : [undefined]) this.open(ip)
    this.starting = false
    // réseau sans multicast : l'ajout par adresse reste possible, et la
    // prochaine demande essaiera de nouveau
    if (this.cards.length === 0) this.on = null
  }

  private open(ip: string | undefined): void {
    let b: Bonjour | undefined
    let asker: Bonjour | undefined
    const drop = () => {
      this.cards = this.cards.filter((c) => c.bonjour !== b)
      for (const x of [b, asker]) {
        try {
          x?.destroy()
        } catch {
          // déjà fermé
        }
      }
    }
    try {
      const me = this.me()
      const tag = instanceTag(me.instanceId)
      // écoute sur toutes les adresses (un groupe multicast ne s'entend pas
      // depuis une adresse précise sur Mac et Linux), parle par cette carte
      b = new Bonjour((ip ? { interface: ip, bind: '0.0.0.0' } : {}) as never, drop)
      // port 5353 pris par un autre programme : cette carte est laissée
      const server = (b as unknown as Inner).server
      server?.mdns?.on('error', drop)
      // question venue d'un port à elle : réponse directe en plus
      server?.mdns?.on('query', (q: unknown, from: { port: number }) => {
        if (from.port === 5353) return
        const respond = (res: unknown, cb?: () => void) => server.mdns!.respond(res, from, cb)
        server.respondToQuery.call(Object.create(server, { mdns: { value: { respond } } }), q)
      })
      // pas de vérification du nom : deux cartes sur le même réseau se
      // prendraient l'une l'autre pour un doublon
      b.publish({ name: `${me.name.slice(0, 40)} ${tag.slice(0, 4)}`, type: SERVICE_TYPE, port: me.port, probe: false, txt: { i: tag, n: me.name.slice(0, 60), p: me.platform, v: '1' } })
      if (ip) {
        const socket = dgram.createSocket('udp4')
        socket.once('listening', () => {
          try {
            socket.setMulticastInterface(ip)
            socket.setMulticastTTL(255)
          } catch {
            // carte partie entre-temps
          }
        })
        socket.on('error', () => {})
        socket.bind(0, ip)
        asker = new Bonjour({ socket, bind: false, multicast: false } as never, () => {})
        ;(asker as unknown as Inner).server?.mdns?.on('error', () => {})
      }
      const browsers = [b, asker].flatMap((x) => (x ? [x.find({ type: SERVICE_TYPE })] : []))
      this.cards.push({ bonjour: b, browsers, asker })
      const seen = (s: Service) => {
        const txt = (s.txt ?? {}) as Record<string, unknown>
        const id = typeof txt.i === 'string' ? txt.i : ''
        if (!/^[0-9a-f]{16}$/.test(id) || id === tag) return
        // d'abord l'adresse d'où vient la réponse : celle-là nous joint
        const from = s.referer?.address
        const ips = [...new Set([...(from ? [from] : []), ...(s.addresses ?? [])])].filter((a) => IPV4.test(a))
        if (ips.length === 0) return
        const hosts = ips.map((x) => `${x}:${s.port}`)
        const before = this.found.get(id)
        const same = before && before.hosts[0]?.endsWith(`:${s.port}`)
        this.found.set(id, {
          tag: id,
          name: String(txt.n ?? s.name).slice(0, 60),
          platform: /^(mac|windows|linux)$/.test(String(txt.p)) ? String(txt.p) : '',
          // vu par plusieurs cartes : toutes ses adresses
          hosts: [...new Set([...(same ? before.hosts : []), ...hosts])].slice(0, 8),
        })
        this.onChange()
      }
      for (const br of browsers) {
        br.on('up', seen)
        br.on('txt-update', seen)
        br.on('srv-update', seen)
        br.on('down', (s: Service) => {
          const id = String((s.txt as Record<string, unknown> | undefined)?.i ?? '')
          if (this.found.delete(id)) this.onChange()
        })
      }
    } catch {
      drop()
    }
  }

  /** Nouvelle question sur le réseau (fenêtre d'ajout ouverte). */
  refresh(): void {
    for (const c of this.cards) {
      try {
        for (const br of c.browsers) br.update()
      } catch {
        // réseau coupé
      }
    }
  }

  stop(): void {
    const cards = this.cards
    this.cards = []
    this.on = null
    this.found.clear()
    for (const { bonjour: b, asker } of cards) {
      try {
        asker?.destroy()
        b.unpublishAll(() => {
          try {
            b.destroy()
          } catch {
            // déjà fermé
          }
        })
      } catch {
        // déjà fermé
      }
    }
  }

  list(): Nearby[] {
    return [...this.found.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  hostsOf(instanceId: string): string[] {
    return this.found.get(instanceTag(instanceId))?.hosts ?? []
  }
}
