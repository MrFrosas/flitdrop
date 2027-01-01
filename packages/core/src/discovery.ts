// Ordinateurs Flitdrop du même réseau, trouvés tout seuls (mDNS, le « Bonjour »
// d'Apple, service _flitdrop._tcp) : pour ajouter un autre ordinateur sans
// taper d'adresse, et le retrouver quand son adresse change.
//
// Discret : rien n'est annoncé ni cherché tant que personne n'ajoute
// d'appareil et qu'aucun ordinateur n'est relié (sur un wifi public, le nom du
// PC n'est donc pas visible). L'annonce porte le nom du PC, son système et une
// empreinte de son identité, jamais l'identité elle-même ni une clé.
import { createHash } from 'node:crypto'
import { Bonjour, type Browser, type Service } from 'bonjour-service'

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

export class Discovery {
  private bonjour: Bonjour | null = null
  private browser: Browser | null = null
  private found = new Map<string, Nearby>()
  private starting = false

  constructor(private me: () => { name: string; port: number; instanceId: string; platform: string }, private onChange: () => void) {}

  get running(): boolean {
    return this.bonjour !== null
  }

  start(): void {
    if (this.bonjour || this.starting) return
    this.starting = true
    try {
      const me = this.me()
      const tag = instanceTag(me.instanceId)
      const b = new Bonjour({}, () => this.stop())
      this.bonjour = b
      b.publish({ name: `${me.name.slice(0, 40)} ${tag.slice(0, 4)}`, type: SERVICE_TYPE, port: me.port, txt: { i: tag, n: me.name.slice(0, 60), p: me.platform, v: '1' } })
      const br = b.find({ type: SERVICE_TYPE })
      this.browser = br
      const seen = (s: Service) => {
        const txt = (s.txt ?? {}) as Record<string, unknown>
        const id = typeof txt.i === 'string' ? txt.i : ''
        if (!/^[0-9a-f]{16}$/.test(id) || id === tag) return
        const ips = (s.addresses ?? []).filter((a) => IPV4.test(a))
        if (ips.length === 0) return
        this.found.set(id, {
          tag: id,
          name: String(txt.n ?? s.name).slice(0, 60),
          platform: /^(mac|windows|linux)$/.test(String(txt.p)) ? String(txt.p) : '',
          hosts: ips.map((ip) => `${ip}:${s.port}`),
        })
        this.onChange()
      }
      br.on('up', seen)
      br.on('txt-update', seen)
      br.on('down', (s: Service) => {
        const id = String((s.txt as Record<string, unknown> | undefined)?.i ?? '')
        if (this.found.delete(id)) this.onChange()
      })
    } catch {
      // réseau sans multicast : l'ajout par adresse reste possible
      this.stop()
    } finally {
      this.starting = false
    }
  }

  /** Nouvelle question sur le réseau (fenêtre d'ajout ouverte). */
  refresh(): void {
    try {
      this.browser?.update()
    } catch {
      // réseau coupé
    }
  }

  stop(): void {
    const b = this.bonjour
    this.bonjour = null
    this.browser = null
    this.found.clear()
    if (!b) return
    try {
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

  list(): Nearby[] {
    return [...this.found.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  hostsOf(instanceId: string): string[] {
    return this.found.get(instanceTag(instanceId))?.hosts ?? []
  }
}
