// Outils des tests de transfert : serveur jetable, téléphone simulé, et
// mandataire TCP qui imite un mauvais réseau.
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { startServer, type RunningServer } from '../src/server.js'
import { open, openJSON, randomToken, seal, sealJSON } from '../src/crypto.js'
import { b64u } from '../src/util.js'

export const sha = (b: Uint8Array | string): string =>
  crypto.createHash('sha256').update(typeof b === 'string' ? fs.readFileSync(b) : b).digest('hex')
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
export async function until(ok: () => unknown, ms = 15_000, what = ''): Promise<void> {
  for (const end = Date.now() + ms; !(await ok()); await sleep(25)) if (Date.now() > end) throw new Error('délai dépassé ' + what)
}

export interface Box {
  srv: RunningServer
  home: string
  dl: string
  tmp: string
  admin: (p: string, body?: unknown) => Promise<{ status: number; json: Record<string, any> }>
  state: () => Promise<Record<string, any>>
  /** même dossier, même port : l'app relancée */
  restart: (between?: () => void) => Promise<void>
  end: () => Promise<void>
}

export async function box(name = 'PC'): Promise<Box> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-tr-'))
  const dl = path.join(home, 'dl')
  const start = async (port: number) => {
    process.env.FLITDROP_DOWNLOADS = dl
    const srv = await startServer({ port, home, quiet: true, disableClipboard: true })
    delete process.env.FLITDROP_DOWNLOADS
    srv.cfg.deviceName = name
    return srv
  }
  const b: Box = {
    srv: await start(0),
    home,
    dl,
    tmp: path.join(dl, '.tmp'),
    admin: async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${b.srv.port}/api/admin${p}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-token': b.srv.adminToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: r.status, json: (await r.json()) as Record<string, any> }
    },
    state: async () => (await b.admin('/state')).json,
    restart: async (between) => {
      const port = b.srv.port
      await b.srv.close()
      between?.()
      b.srv = await start(port)
    },
    end: async () => {
      await b.srv.close()
      fs.rmSync(home, { recursive: true, force: true })
    },
  }
  return b
}

export interface Started {
  status: number
  code?: string
  transferId: string
  have: number[]
  resumed?: boolean
}

export class Phone {
  constructor(
    private at: Box,
    readonly id: string,
    private key: Uint8Array
  ) {}
  static async pair(at: Box): Promise<Phone> {
    const { url } = (await at.admin('/pair/new', {})).json as { url: string }
    const [id, k] = url.split('#')[1]!.split('.') as [string, string]
    const p = new Phone(at, id, b64u.dec(k))
    const h = await p.call('/hello', 'hello', { deviceLabel: 'iPhone', platform: 'iphone' })
    if (h.json.newKey) p.key = b64u.dec(h.json.newKey as string)
    return p
  }
  aad(purpose: string, extra = ''): string {
    return `wd1|${this.id}|${purpose}${extra ? '|' + extra : ''}`
  }
  post(p: string, purpose: string, obj: object): Promise<Response> {
    return fetch(`http://127.0.0.1:${this.at.srv.port}/api/phone${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': this.id },
      body: JSON.stringify({ p: sealJSON(this.key, { ...obj, ts: Date.now(), jti: randomToken(9) }, this.aad(purpose)) }),
    })
  }
  async call(p: string, purpose: string, obj: object = {}): Promise<{ status: number; json: Record<string, any> }> {
    const r = await this.post(p, purpose, obj)
    const json = (await r.json()) as Record<string, any>
    return { status: r.status, json: r.ok && json.p ? openJSON(this.key, json.p as string, this.aad(purpose + ':res')) : json }
  }
  async init(name: string, size: number, chunkSize: number, more: object = {}): Promise<Started> {
    const r = await this.call('/transfer/init', 'init', { meta: { name, size, chunkSize, chunks: Math.ceil(size / chunkSize), ...more } })
    return { status: r.status, ...r.json } as Started
  }
  chunkBody(tid: string, n: number, data: Uint8Array): Uint8Array {
    return seal(this.key, data, this.aad('chunk', `${tid}|${n}`))
  }
  async chunk(tid: string, n: number, data: Uint8Array, damage?: (b: Uint8Array) => void): Promise<{ status: number; json: Record<string, any> }> {
    const body = this.chunkBody(tid, n, data)
    damage?.(body)
    const r = await fetch(`http://127.0.0.1:${this.at.srv.port}/api/phone/transfer/${tid}/chunk/${n}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-wd-device': this.id },
      body: body as unknown as BodyInit,
    })
    return { status: r.status, json: (await r.json()) as Record<string, any> }
  }
  async status(tid: string): Promise<{ status: number; json: Record<string, any> }> {
    const r = await fetch(`http://127.0.0.1:${this.at.srv.port}/api/phone/transfer/${tid}/status`, { headers: { 'x-wd-device': this.id } })
    return { status: r.status, json: (await r.json()) as Record<string, any> }
  }
  finish(tid: string): Promise<{ status: number; json: Record<string, any> }> {
    return this.call(`/transfer/${tid}/finish`, 'finish', { transferId: tid })
  }
  /** Télécharge et déchiffre ; les trames sont vérifiées avec leur indice absolu. */
  async download(itemId: string, more: { from?: number; tag?: string } = {}): Promise<{ status: number; code?: string; frames: Uint8Array[] }> {
    const r = await this.post(`/outbox/${itemId}/download`, 'download', { itemId, ...more })
    if (!r.ok) return { status: r.status, code: ((await r.json()) as { code: string }).code, frames: [] }
    const all = Buffer.from(await r.arrayBuffer())
    const frames: Uint8Array[] = []
    let i = more.from ?? 0
    for (let at = 0; at < all.length; ) {
      const len = all.readUInt32BE(at)
      frames.push(open(this.key, all.subarray(at + 4, at + 4 + len), this.aad('dl', `${itemId}|${i++}`)))
      at += 4 + len
    }
    return { status: r.status, frames }
  }
}

/** Mandataire TCP : latence, débit limité, coupures, silence, octet abîmé. */
export class BadNetwork {
  latencyMs = 0
  /** octets par seconde vers le serveur, toutes connexions ensemble (0 : sans limite) */
  rate = 0
  /** coupe tout une fois ce nombre d'octets passé */
  cutAt = Infinity
  onCut: () => void = () => {}
  /** abîme un octet à cette position du flux, une seule fois */
  damageAt = Infinity
  /** les octets n'avancent plus, sans erreur : wifi perdu */
  silent = false
  sent = 0
  connections = 0
  port = 0
  private down = false
  private clock = 0
  private socks = new Set<net.Socket>()
  private server: net.Server

  constructor(public target: () => number) {
    this.server = net.createServer((c) => this.accept(c))
  }
  get host(): string {
    return `127.0.0.1:${this.port}`
  }
  async open(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(this.port, '127.0.0.1', r))
    this.port = (this.server.address() as net.AddressInfo).port
    return this
  }
  cut(stayDown = false): void {
    this.down = stayDown
    for (const s of this.socks) s.destroy()
  }
  up(): void {
    this.down = false
    this.silent = false
  }
  async close(): Promise<void> {
    this.cut(true)
    await new Promise((r) => this.server.close(r))
  }
  private accept(c: net.Socket): void {
    if (this.down) return void c.destroy()
    this.connections++
    const s = net.connect(this.target(), '127.0.0.1')
    for (const x of [c, s]) {
      this.socks.add(x)
      x.setNoDelay(true)
      x.on('error', () => {})
      x.on('close', () => this.socks.delete(x))
      x.setMaxListeners(0)
    }
    // serveur éteint : refusé avant d'avoir rien lu, comme sur un vrai réseau
    s.once('error', () => c.destroy())
    s.once('connect', () => {
      void this.pass(c, s, true)
      void this.pass(s, c, false)
    })
  }
  private async pass(from: net.Socket, to: net.Socket, up: boolean): Promise<void> {
    try {
      for await (const raw of from) {
        const d = raw as Buffer
        if (this.latencyMs) await sleep(this.latencyMs)
        if (up) {
          if (this.damageAt < this.sent + d.length) {
            d[Math.max(0, this.damageAt - this.sent)]! ^= 1
            this.damageAt = Infinity
          }
          this.sent += d.length
          if (this.rate) {
            this.clock = Math.max(this.clock, Date.now()) + (d.length * 1000) / this.rate
            // les minuteries de Windows durent au moins 15 ms : une pause par
            // petit bloc briderait tous les liens au même débit
            const ahead = this.clock - Date.now()
            if (ahead > 16) await sleep(ahead)
          }
          if (this.sent >= this.cutAt) {
            this.cutAt = Infinity
            this.onCut()
            return
          }
        }
        while (this.silent && !to.destroyed) await sleep(20)
        if (to.destroyed) return
        if (!to.write(d)) await new Promise<void>((r) => (to.once('drain', r), to.once('close', () => r())))
      }
      if (from.errored || from.destroyed) to.destroy()
      else to.end()
    } catch {
      to.destroy()
    }
  }
}
