// Liaison entre deux ordinateurs (Mac et PC, deux PC…).
//
// Chaque Flitdrop sait déjà recevoir d'un téléphone. Ici, un ordinateur joue
// le rôle du téléphone auprès de l'autre : mêmes routes, même chiffrement
// (XChaCha20-Poly1305), même code à 6 chiffres. Un seul appairage suffit pour
// les deux sens : celui qui tape le code remet, dans son premier hello chiffré,
// un appairage vers lui-même (`peer`). Chaque ordinateur garde donc pour
// l'autre une fiche d'appareil (pour recevoir) et un `link` (pour envoyer).
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { CHUNK_SIZE, PROTOCOL_TAG } from './constants.js'
import { CODEPAIR_AAD, codePairKey, normalizeCode } from './codepair.js'
import { openJSON, randomToken, sealJSON } from './crypto.js'
import { freePart, sealFromFile } from './sealpool.js'

/** De quoi joindre l'autre ordinateur : l'appairage qu'IL a créé pour nous. */
export interface PeerLink {
  id: string
  keyB64: string
  instanceId: string
  hosts: string[]
}

export class PeerError extends Error {
  /** coupé avant que rien ne parte : à refaire tout de suite sans risque */
  stale = false
  constructor(
    readonly key: string,
    readonly status = 0
  ) {
    super(key)
  }
}

const ID_RE = /^[A-Za-z0-9_-]{6,40}$/
const KEY_RE = /^[A-Za-z0-9_-]{43}$/
// adresse IPv4 ou nom court du réseau local, et un port
const HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[A-Za-z0-9-]{1,63}(?:\.local)?):\d{2,5}$/

/** Réseau local seulement : un `peer` forgé ne fait pas appeler un site. */
export function isLanHost(h: unknown): h is string {
  if (typeof h !== 'string' || !HOST_RE.test(h)) return false
  const port = Number(h.slice(h.lastIndexOf(':') + 1))
  if (port < 1 || port > 65535) return false
  const ip = h.slice(0, h.lastIndexOf(':'))
  if (!/^\d/.test(ip) || !/^\d+\./.test(ip)) return true
  const [a, b] = ip.split('.').map(Number) as [number, number]
  if (ip.split('.').some((x) => Number(x) > 255)) return false
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
}

export function cleanHosts(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter(isLanHost))].slice(0, 8) : []
}

/** `peer` reçu dans un hello : validé, ou null. */
export function cleanPeerLink(raw: unknown): PeerLink | null {
  const p = raw as Partial<Record<keyof PeerLink, unknown>> | null
  if (!p || typeof p !== 'object') return null
  const hosts = cleanHosts(p.hosts)
  if (typeof p.id !== 'string' || !ID_RE.test(p.id)) return null
  if (typeof p.keyB64 !== 'string' || !KEY_RE.test(p.keyB64)) return null
  if (typeof p.instanceId !== 'string' || !ID_RE.test(p.instanceId) || hosts.length === 0) return null
  return { id: p.id, keyB64: p.keyB64, instanceId: p.instanceId, hosts }
}

const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'))

// ---------- HTTP entre ordinateurs ----------
// http de Node plutôt que fetch : les octets chiffrés partent sans copie, on
// sait ce qui est vraiment parti, et une adresse morte se voit en 3 secondes.

const agent = new http.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4 })
const CONNECT_MS = 3000
// écriture du corps par tranches : suit la progression et détecte un lien figé
const SLICE = 256 * 1024

interface Reply {
  status: number
  json: Record<string, unknown>
}
interface RequestOptions {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string | Uint8Array[]
  /** attente maximale de la réponse, une fois le corps parti */
  answerMs: number
  /** connexion neuve, jamais réutilisée (message qu'on ne répète pas) */
  fresh?: boolean
  signal?: AbortSignal
  /** octets du corps confiés au réseau */
  onSent?: (bytes: number) => void
}

/** Oublie les mesures (tests). */
export const _forgetMeasures = (): void => measured.clear()
/** Adresse retenue pour cet ordinateur (diagnostic). */
export const fastestHost = (linkId: string): string | undefined => measured.get(linkId)?.host

function request(host: string, route: string, o: RequestOptions): Promise<Reply> {
  return new Promise((resolve, reject) => {
    if (o.signal?.aborted) return reject(new PeerError('peerUnreachable'))
    const colon = host.lastIndexOf(':')
    const slices: Uint8Array[] = []
    for (const p of typeof o.body === 'string' ? [Buffer.from(o.body)] : (o.body ?? []))
      for (let i = 0; i < p.length; i += SLICE) slices.push(p.subarray(i, i + SLICE))
    const length = slices.reduce((n, p) => n + p.length, 0)
    const req = http.request({
      host: host.slice(0, colon),
      port: Number(host.slice(colon + 1)),
      path: route,
      method: o.method ?? 'POST',
      agent: o.fresh ? false : agent,
      family: 4,
      headers: { ...o.headers, ...(o.method === 'GET' ? {} : { 'content-length': String(length) }) },
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    let over = false
    let flushed = 0
    const end = (err: PeerError | null, r?: Reply) => {
      if (over) return
      over = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      if (err) {
        req.destroy()
        reject(err)
      } else resolve(r!)
    }
    const lost = () => {
      const e = new PeerError('peerUnreachable')
      // connexion gardée ouverte que l'autre venait de fermer : rien n'est
      // vraiment parti, à refaire sur une neuve
      e.stale = req.reusedSocket && !o.signal?.aborted && flushed <= 2 * SLICE
      end(e)
    }
    const onAbort = lost
    const arm = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(lost, ms)
    }
    o.signal?.addEventListener('abort', onAbort, { once: true })
    req.on('error', lost)
    arm(CONNECT_MS)
    req.on('socket', (s) => {
      const up = () => arm(o.answerMs)
      if (s.connecting) s.once('connect', up)
      else up()
    })
    req.on('response', (res) => {
      const parts: Buffer[] = []
      let got = 0
      res.on('data', (c: Buffer) => {
        // réponse bornée : l'autre ordinateur ne renvoie que de petits messages
        if ((got += c.length) > 4_000_000) return lost()
        parts.push(c)
      })
      res.on('error', lost)
      res.on('aborted', lost)
      res.on('end', () => {
        let json: Record<string, unknown> = {}
        try {
          const v: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
          if (v && typeof v === 'object') json = v as Record<string, unknown>
        } catch {
          // pas du JSON : pas Flitdrop, ou page d'erreur
        }
        end(null, { status: res.statusCode ?? 0, json })
        // refusé avant d'avoir tout lu : inutile d'envoyer le reste
        if (next < slices.length) req.destroy()
      })
    })
    // deux tranches d'avance dans la file : la carte réseau n'attend jamais
    let next = 0
    let waiting = 0
    const pump = () => {
      while (!over && waiting < 2 && next < slices.length) {
        const s = slices[next++]!
        waiting++
        req.write(s, (e) => {
          if (e || over) return
          waiting--
          flushed += s.length
          arm(o.answerMs)
          o.onSent?.(s.length)
          pump()
        })
        if (next === slices.length) req.end()
      }
    }
    if (slices.length === 0) req.end()
    else pump()
  })
}

/** Les adresses de la liste où quelque chose répond, essayées ensemble. */
async function awake(hosts: string[]): Promise<string[]> {
  const up = await Promise.all(
    hosts.map(
      (h) =>
        new Promise<boolean>((resolve) => {
          const colon = h.lastIndexOf(':')
          const s = net.connect({ host: h.slice(0, colon), port: Number(h.slice(colon + 1)), family: 4 })
          const t = setTimeout(() => done(false), CONNECT_MS)
          const done = (ok: boolean) => {
            clearTimeout(t)
            s.destroy()
            resolve(ok)
          }
          s.once('connect', () => done(true))
          s.once('error', () => done(false))
        })
    )
  )
  return hosts.filter((_, i) => up[i])
}

const JSON_TYPE = { 'content-type': 'application/json' }
// refus qui peuvent venir d'une autre machine, à l'ancienne adresse du bon
// ordinateur : on essaie les autres adresses avant de les croire
const MAYBE_OTHER = new Set(['deviceUnknown', 'authRefused', 'pairingExpired', 'wrongPc', 'notFound'])
// l'envoi retentera : coupure, veille, redémarrage, trop d'envois à la fois
const isPassing = (e: PeerError): boolean => e.status === 0 || e.status === 429 || e.status === 408 || (e.status >= 500 && !e.key.startsWith('disk'))

// morceaux envoyés à la fois, selon le débit mesuré : sur un lien lent, un seul,
// pour ne pas perdre des minutes de travail à chaque coupure
// (en gigabit, une connexion seule plafonne aux deux tiers du lien, six le
// remplissent)
const MAX_LANES = 6
// Un ordinateur branché par câble ET en wifi a deux adresses sur le même
// réseau ; rien dans leur nom ne dit laquelle est la plus rapide. Un gros envoi
// fait passer quelques morceaux par chacune et garde la meilleure, pour cet
// envoi et les suivants.
const MEASURE_AGAIN_MS = 10 * 60_000
const MAX_RIVALS = 3
// il faut une vraie différence pour changer d'adresse
const CLEARLY_FASTER = 1.1
const measured = new Map<string, { host: string; rivals: string; at: number }>()
interface Lap {
  host: string
  launched: number
  done: number
  t0: number
  ms: number
  stop: AbortController
  timer?: ReturnType<typeof setTimeout>
}

/** Délais d'un lien figé (raccourcis par les tests). `quietMs` : plus un octet
 *  depuis, on demande à l'autre s'il est là ; deux silences, l'essai s'arrête. */
export const linkTiming = { quietMs: 10_000, probeMs: 6000, everyMs: 2000 }
const GIVE_UP_QUIET_MS = 120_000
// sans aucun morceau passé depuis ce délai, l'envoi rend la main (« en
// attente ») ; rappelé au retour de l'autre ordinateur, il reprend où il était
const PATIENCE_MS = 45_000

/** Ce qu'un envoi retient d'un essai à l'autre. */
export interface SendMemo {
  tid?: string
  /** le fichier est un dossier réuni par zipFolder */
  folder?: boolean
}

/** Code à 6 chiffres affiché sur l'autre ordinateur : rend l'appairage. */
export async function claimCode(host: string, rawCode: string): Promise<PeerLink> {
  const code = normalizeCode(rawCode)
  if (!code) throw new PeerError('pairCodeWrong', 404)
  if (!isLanHost(host)) throw new PeerError('peerUnreachable')
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const pub = String(publicKey.export({ format: 'jwk' }).x)
  const { status, json } = await request(host, '/api/pair/code', { body: JSON.stringify({ code, pub }), headers: JSON_TYPE, answerMs: 8000, fresh: true })
  if (status === 404 && json.code === 'pairCodeWrong') throw new PeerError('pairCodeWrong', 404)
  if (status === 404) throw new PeerError('peerOld', 404)
  if (status === 429) throw new PeerError('tooManyTries', 429)
  if (status !== 200 || typeof json.pub !== 'string' || typeof json.p !== 'string') throw new PeerError('peerUnreachable', status)
  try {
    const peer = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: json.pub }, format: 'jwk' })
    const shared = new Uint8Array(crypto.diffieHellman({ privateKey, publicKey: peer }))
    if (shared.every((b) => b === 0)) throw new Error('weak')
    const got = openJSON<Record<string, unknown>>(codePairKey(shared, code, pub, json.pub), json.p, CODEPAIR_AAD)
    const link = cleanPeerLink({ ...got, hosts: [host] })
    if (link) return link
  } catch {
    // réponse illisible : pas le Flitdrop attendu
  }
  throw new PeerError('peerUnreachable')
}

/** Conversation avec un ordinateur relié. */
export class PeerClient {
  constructor(
    private link: PeerLink,
    /** adresses vues à l'instant sur le réseau (mDNS), essayées aussi */
    private extraHosts: () => string[] = () => []
  ) {}

  private aad(purpose: string, extra = ''): string {
    return `${PROTOCOL_TAG}|${this.link.id}|${purpose}${extra ? '|' + extra : ''}`
  }

  private hosts(): string[] {
    const all = [...new Set([...this.link.hosts, ...cleanHosts(this.extraHosts())])]
    // la plus rapide, mesurée lors d'un gros envoi
    const best = measured.get(this.link.id)?.host
    return best && all.includes(best) ? [best, ...all.filter((h) => h !== best)] : all
  }

  /** Requête chiffrée. L'adresse qui répond passe en tête. Une réponse que
   *  notre clé n'ouvre pas vient d'une autre machine : adresse suivante. */
  async call<T = Record<string, unknown>>(purpose: string, route: string, obj: Record<string, unknown>, timeoutMs = 10_000, signal?: AbortSignal): Promise<T> {
    const key = unb64(this.link.keyB64)
    let refused: PeerError | null = null
    let unreachable = false
    const attempt = async (host: string): Promise<T | undefined> => {
      const p = sealJSON(key, { ...obj, ts: Date.now(), jti: randomToken(12) }, this.aad(purpose))
      let r: Reply
      try {
        r = await request(host, route, { body: JSON.stringify({ p }), headers: { ...JSON_TYPE, 'x-wd-device': this.link.id }, answerMs: timeoutMs, fresh: true, signal })
      } catch {
        unreachable = true
        return undefined
      }
      if (r.status === 200 && typeof r.json.p === 'string') {
        try {
          const out = openJSON<T>(key, r.json.p, this.aad(purpose + ':res'))
          this.prefer(host)
          return out
        } catch {
          unreachable = true
          return undefined
        }
      }
      const e = new PeerError(typeof r.json.code === 'string' ? r.json.code : r.json.error === 'daily_limit' ? 'dailyLimit' : 'internal', r.status)
      // vraie réponse de transfert : définitive, les autres adresses sont
      // celles du même ordinateur (une validation refusée n'est pas redemandée)
      if (!MAYBE_OTHER.has(e.key)) throw e
      refused = e
      return undefined
    }
    const [first, ...others] = this.hosts()
    if (first) {
      const out = await attempt(first)
      if (out !== undefined) return out
    }
    for (const host of others.length > 0 && !signal?.aborted ? await awake(others) : []) {
      const out = await attempt(host)
      if (out !== undefined) return out
    }
    // une adresse muette : l'ordinateur est peut-être éteint, et c'est une
    // autre machine qui a répondu non à sa place
    throw unreachable || !refused ? new PeerError('peerUnreachable') : refused
  }

  private prefer(host: string): void {
    // une autre a répondu : la plus rapide, essayée d'abord, n'est plus là
    if (measured.has(this.link.id) && measured.get(this.link.id)!.host !== host) measured.delete(this.link.id)
    if (this.link.hosts[0] === host) return
    this.link.hosts = [host, ...this.link.hosts.filter((h) => h !== host)].slice(0, 8)
  }

  async hello(info: { name: string; platform: string; hosts: string[]; instanceId: string; peer?: PeerLink }): Promise<{ name: string; platform: string; features: string[] }> {
    const r = await this.call<{ desktopName?: unknown; instanceId?: unknown; newKey?: unknown; hosts?: unknown; platform?: unknown; features?: unknown }>('hello', '/api/phone/hello', {
      deviceLabel: info.name,
      platform: info.platform,
      peer: info.peer,
      peerHosts: info.hosts,
    }, 6000)
    if (r.instanceId !== this.link.instanceId) throw new PeerError('peerUnreachable')
    const best = this.link.hosts[0]
    const hosts = cleanHosts([best, ...(Array.isArray(r.hosts) ? (r.hosts as unknown[]) : [])])
    if (hosts.length > 0) this.link.hosts = hosts
    // clé de session : adoptée, et confirmée par la requête suivante
    if (typeof r.newKey === 'string' && KEY_RE.test(r.newKey)) this.link.keyB64 = r.newKey
    return {
      name: typeof r.desktopName === 'string' ? r.desktopName : '',
      platform: /^(mac|windows|linux)$/.test(String(r.platform)) ? String(r.platform) : 'computer',
      features: Array.isArray(r.features) ? r.features.filter((f): f is string => typeof f === 'string') : [],
    }
  }

  async sendText(text: string, mode: 'clip' | 'message'): Promise<void> {
    await this.call('text', '/api/phone/text', { text, mode }, 15_000)
  }

  /** Image copiée ici, à coller là-bas. */
  async sendImage(img: { png: string; thumb: string; w: number; h: number }): Promise<void> {
    await this.call('clipimage', '/api/phone/clipimage', img, 30_000)
  }

  async bye(): Promise<void> {
    await this.call('bye', '/api/phone/bye', {}, 3000)
  }

  /** Morceaux déjà arrivés, demandés en clair ; null : transfert inconnu. */
  private async status(tid: string, signal?: AbortSignal): Promise<Set<number> | null> {
    let answered = false
    const hosts = this.hosts()
    const ask = async (host: string): Promise<Set<number> | null> => {
      try {
        const r = await request(host, `/api/phone/transfer/${tid}/status`, { method: 'GET', headers: { 'x-wd-device': this.link.id }, answerMs: 6000, fresh: true, signal })
        answered = true
        if (r.status !== 200 || !Array.isArray(r.json.have)) return null
        this.prefer(host)
        return new Set((r.json.have as unknown[]).filter((n): n is number => Number.isInteger(n)))
      } catch {
        return null
      }
    }
    const first = await ask(hosts[0]!)
    if (first) return first
    for (const h of hosts.length > 1 ? await awake(hosts.slice(1)) : []) {
      const have = await ask(h)
      if (have) return have
    }
    if (!answered) throw new PeerError('peerUnreachable')
    return null
  }

  /** Envoie un fichier ; rend le nom donné à l'arrivée. Une coupure, un
   *  changement d'adresse ou un redémarrage de l'autre côté : il reprend aux
   *  morceaux manquants. Sans rien de passé depuis 45 s, il lève
   *  'peerUnreachable' ; rappelé plus tard, il reprend encore. */
  async sendFile(file: string, name: string, onProgress: (bytes: number, size: number) => void, signal?: AbortSignal, memo: SendMemo = {}): Promise<string> {
    const fh = await fs.promises.open(file, 'r')
    const reading = new Set<Promise<unknown>>()
    try {
      const st = await fh.stat()
      const chunks = Math.ceil(st.size / CHUNK_SIZE)
      const job: SendJob = {
        fh,
        size: st.size,
        chunks,
        meta: {
          name,
          size: st.size,
          chunkSize: CHUNK_SIZE,
          chunks,
          lastModified: st.mtimeMs,
          ...(memo.folder ? { folder: true } : {}),
          // le même fichier, inchangé : toujours le même identifiant
          resume: crypto.createHash('sha256').update(`${path.resolve(file)}|${st.size}|${st.mtimeMs}|${st.ino}`).digest('base64url').slice(0, 32),
        },
        memo,
        reading,
        lastOk: 0,
        shown: 0,
        onProgress,
        unchanged: async () => {
          const now = await fh.stat()
          return now.size === st.size && now.mtimeMs === st.mtimeMs
        },
      }
      let lostTransfers = 0
      for (let tries = 0; ; tries++) {
        const before = job.lastOk
        try {
          return await this.sendRound(job, signal)
        } catch (e) {
          if (signal?.aborted) throw new PeerError('cancelled')
          const err = e instanceof PeerError ? e : new PeerError((e as NodeJS.ErrnoException)?.code === 'SHORT_READ' ? 'fileChanged' : 'internal', 400)
          if (err.key === 'transferNotFound' || err.key === 'transferDone' || err.key === 'transferIncomplete') {
            // oublié par l'autre (effacé, ancienne version redémarrée) : il
            // dira au prochain début ce qu'il a encore
            if (err.key !== 'transferIncomplete') memo.tid = undefined
            if (++lostTransfers > 5) throw err
          } else if (!isPassing(err)) throw err
          if (job.lastOk > before) tries = 0
          // jamais joint (lastOk à 0) : dit tout de suite, la file guette son retour
          if (Date.now() - job.lastOk > PATIENCE_MS) throw err.status === 0 || err.status >= 500 ? new PeerError('peerUnreachable') : err
          await pause(Math.min(4000, 250 * 2 ** tries), signal)
        }
      }
    } finally {
      // un fil lit peut-être encore ce fichier : refermé après lui
      await Promise.allSettled([...reading])
      await fh.close().catch(() => {})
    }
  }

  /** Un essai : où en est l'autre, ce qui manque, puis « fini ». Toute coupure
   *  arrête l'essai entier ; le suivant repart de ce que l'autre a reçu. */
  private async sendRound(job: SendJob, signal?: AbortSignal): Promise<string> {
    const { memo, size, chunks } = job
    let have = memo.tid ? await this.status(memo.tid, signal) : null
    if (have) job.lastOk = Date.now()
    else {
      // l'autre ordinateur peut demander une validation (60 s)
      const r = await this.call<{ transferId?: unknown; have?: unknown }>('init', '/api/phone/transfer/init', { meta: job.meta }, 75_000, signal)
      if (typeof r.transferId !== 'string' || !ID_RE.test(r.transferId)) throw new PeerError('internal', 400)
      memo.tid = r.transferId
      have = new Set(Array.isArray(r.have) ? (r.have as unknown[]).filter((n): n is number => Number.isInteger(n)) : [])
      job.lastOk = Date.now()
    }
    const tid = memo.tid!
    const lenOf = (n: number) => Math.min(CHUNK_SIZE, size - n * CHUNK_SIZE)
    const todo: number[] = []
    let done = 0
    for (let n = 0; n < chunks; n++) have.has(n) ? (done += lenOf(n)) : todo.push(n)
    let moving = 0
    const show = () => {
      // jamais en recul, et 100 % seulement quand tout est confirmé
      const now = Math.min(done + moving, size)
      if (now > job.shown) job.onProgress((job.shown = now), size)
    }
    show()
    if (todo.length > 0) await this.sendChunks(job, tid, todo, lenOf, signal, (sent, acked) => {
      moving += sent
      done += acked
      show()
    })
    // modifié pendant l'envoi : le début et la fin ne vont plus ensemble
    if (!(await job.unchanged())) throw new PeerError('fileChanged', 400)
    const fin = await this.call<{ name?: string }>('finish', `/api/phone/transfer/${tid}/finish`, { transferId: tid }, 120_000, signal)
    return typeof fin.name === 'string' ? fin.name : String(job.meta.name)
  }

  private sendChunks(job: SendJob, tid: string, todo: number[], lenOf: (n: number) => number, signal: AbortSignal | undefined, count: (sent: number, acked: number) => void): Promise<void> {
    const key = unb64(this.link.keyB64)
    const stop = new AbortController()
    let moved = Date.now()
    let next = 0
    let running = 0
    // un seul morceau d'abord, le temps de connaître le débit
    let lanes = 1
    let sized = false

    const sendOne = async (n: number, lap?: Lap): Promise<void> => {
      // la mesure d'une autre adresse s'arrête sans arrêter l'envoi
      const cut = lap ? AbortSignal.any([stop.signal, lap.stop.signal]) : stop.signal
      for (let attempt = 0; ; attempt++) {
        const reading = sealFromFile(job.fh.fd, n * CHUNK_SIZE, lenOf(n), key, this.aad('chunk', `${tid}|${n}`))
        job.reading.add(reading)
        const parts = await reading.finally(() => job.reading.delete(reading))
        if (cut.aborted) throw new PeerError('peerUnreachable')
        const host = lap?.host ?? this.hosts()[0]!
        let sent = 0
        const t0 = Date.now()
        try {
          const r = await request(host, `/api/phone/transfer/${tid}/chunk/${n}`, {
            body: parts,
            headers: { 'content-type': 'application/octet-stream', 'x-wd-device': this.link.id },
            answerMs: GIVE_UP_QUIET_MS,
            signal: cut,
            onSent: (bytes) => {
              moved = Date.now()
              sent += bytes
              count(bytes, 0)
            },
          })
          count(-sent, r.status === 200 ? lenOf(n) : 0)
          sent = 0
          if (r.status === 200) {
            parts.forEach(freePart)
            moved = job.lastOk = Date.now()
            if (lap) return
            sized = true
            const rate = (lenOf(n) * running) / Math.max(1, moved - t0) // octets par ms
            lanes = rate < 1500 ? 1 : rate < 8000 ? 2 : rate < 25_000 ? 4 : MAX_LANES
            return
          }
          const err = new PeerError(typeof r.json.code === 'string' ? r.json.code : 'internal', r.status)
          // abîmé en route, ou l'autre est débordé : le même morceau, encore
          const again = err.key === 'badChunk' ? attempt < 3 : r.status === 429 && attempt < 8
          if (!again) throw err
          await pause(Math.min(4000, 200 * 2 ** attempt), cut)
        } catch (e) {
          count(-sent, 0)
          if (!(e instanceof PeerError) || !e.stale || attempt > 0 || cut.aborted) throw e
        }
      }
    }

    return new Promise<void>((resolve, reject) => {
      let probing = false
      let silences = 0
      // lien figé (wifi perdu, adresse changée, autre ordinateur en veille) :
      // TCP mettrait des minutes à le dire. Un lien seulement lent répond.
      const watch = setInterval(() => {
        const quiet = Date.now() - moved
        if (quiet < linkTiming.quietMs) silences = 0
        if (quiet < linkTiming.quietMs || probing) return
        if (quiet > GIVE_UP_QUIET_MS) return stop.abort()
        probing = true
        request(this.hosts()[0]!, `/api/phone/transfer/${tid}/status`, { method: 'GET', headers: { 'x-wd-device': this.link.id }, answerMs: linkTiming.probeMs, fresh: true, signal: stop.signal })
          .then(() => (silences = 0))
          .catch(() => ++silences >= 2 && stop.abort())
          .finally(() => (probing = false))
      }, linkTiming.everyMs)
      const onAbort = () => stop.abort()
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) stop.abort()
      let failure: unknown = null
      const settle = () => {
        if (running > 0 || (!failure && left() > 0)) return
        clearInterval(watch)
        signal?.removeEventListener('abort', onAbort)
        if (failure) reject(failure)
        else resolve()
      }
      // morceaux à refaire : la mesure qui les portait a été arrêtée
      const again: number[] = []
      const left = () => again.length + todo.length - next

      // ---- quelle adresse est la plus rapide ? ----
      // tour à tour, chacune seule sur le lien, avec le même nombre de morceaux
      let rivals: string[] = []
      let laps: Lap[] | null = null
      let lap: Lap | undefined
      const others = this.hosts().slice(1, 1 + MAX_RIVALS)
      const known = measured.get(this.link.id)
      if (others.length > 0 && left() > 8 && !(known && Date.now() - known.at < MEASURE_AGAIN_MS && others.every((h) => known.rivals.includes(h))))
        void Promise.all(
          others.map((h) =>
            // elle doit connaître ce transfert : sinon c'est une autre machine
            request(h, `/api/phone/transfer/${tid}/status`, { method: 'GET', headers: { 'x-wd-device': this.link.id }, answerMs: 2000, fresh: true, signal: stop.signal }).then(
              (r) => r.status === 200 && Array.isArray(r.json.have),
              () => false
            )
          )
        ).then((ok) => (rivals = others.filter((_, i) => ok[i])))
      const newLap = (host: string): Lap => ({ host, launched: 0, done: 0, t0: 0, ms: Infinity, stop: new AbortController() })
      const lapSize = () => Math.ceil(lanes * 1.5)
      const best = (l: Lap[]) => l.reduce((a, x) => (x.ms * CLEARLY_FASTER < a.ms ? x : a))
      const nextLap = () => {
        const i = lap ? laps!.indexOf(lap) + 1 : 0
        if (i < laps!.length) {
          lap = laps![i]!
          lap.t0 = performance.now()
          const l = lap
          // déjà plus lente que la meilleure : inutile d'attendre la fin
          if (i > 0) l.timer = setTimeout(() => l.stop.abort(), best(laps!.slice(0, i)).ms * 1.3 + 50)
          return
        }
        measured.set(this.link.id, { host: best(laps!).host, rivals: laps!.map((l) => l.host).join(), at: Date.now() })
        laps = null
        lap = undefined
        rivals = []
      }

      const launch = () => {
        while (!failure && left() > 0) {
          // une fois le nombre de morceaux à la fois réglé sur le débit
          if (!laps && sized && rivals.length > 0) {
            if (left() > lapSize() * (rivals.length + 1) + lanes) laps = [newLap(this.hosts()[0]!), ...rivals.map(newLap)]
            else rivals = []
          }
          if (laps && (!lap || lap.launched >= lapSize() || lap.stop.signal.aborted)) {
            // chacune commence sur un lien libre
            if (running > 0) return
            nextLap()
            continue
          }
          if (running >= lanes) return
          const n = again.pop() ?? todo[next++]!
          const mine = lap
          if (mine) mine.launched++
          running++
          sendOne(n, mine)
            .then(() => {
              if (mine && ++mine.done === lapSize()) {
                mine.ms = performance.now() - mine.t0
                clearTimeout(mine.timer)
              }
            })
            .catch((e: unknown) => {
              if (mine && laps && mine !== laps[0] && !stop.signal.aborted) {
                // adresse essayée qui ne va pas : l'envoi continue sans elle
                again.push(n)
                clearTimeout(mine.timer)
                mine.stop.abort()
                return
              }
              failure ??= e
              stop.abort()
            })
            .finally(() => {
              running--
              launch()
              settle()
            })
        }
      }
      launch()
    })
  }
}

interface SendJob {
  fh: fs.promises.FileHandle
  size: number
  chunks: number
  meta: Record<string, unknown>
  memo: SendMemo
  reading: Set<Promise<unknown>>
  /** dernière fois que l'autre a confirmé quelque chose (0 : jamais encore) */
  lastOk: number
  shown: number
  onProgress: (bytes: number, size: number) => void
  unchanged: () => Promise<boolean>
}

/** Attente interrompue tout de suite par l'arrêt. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const end = () => {
      clearTimeout(t)
      signal?.removeEventListener('abort', end)
      resolve()
    }
    const t = setTimeout(end, ms)
    signal?.addEventListener('abort', end, { once: true })
  })
}
