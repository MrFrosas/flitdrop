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
import path from 'node:path'
import { CHUNK_SIZE, PROTOCOL_TAG } from './constants.js'
import { CODEPAIR_AAD, codePairKey, normalizeCode } from './codepair.js'
import { openJSON, randomToken, seal, sealJSON } from './crypto.js'

/** De quoi joindre l'autre ordinateur : l'appairage qu'IL a créé pour nous. */
export interface PeerLink {
  id: string
  keyB64: string
  instanceId: string
  hosts: string[]
}

export class PeerError extends Error {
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

async function post(host: string, route: string, body: BodyInit, headers: Record<string, string>, timeoutMs: number): Promise<{ status: number; json: Record<string, unknown> }> {
  let r: Response
  try {
    r = await fetch(`http://${host}${route}`, { method: 'POST', body, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    throw new PeerError('peerUnreachable')
  }
  // réponse bornée : l'autre ordinateur ne renvoie que de petits messages
  const text = await r.text().catch(() => '')
  let json: Record<string, unknown> = {}
  try {
    if (text.length < 2_000_000) json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // pas du JSON : pas Flitdrop, ou page d'erreur
  }
  return { status: r.status, json }
}

/** Code à 6 chiffres affiché sur l'autre ordinateur : rend l'appairage. */
export async function claimCode(host: string, rawCode: string): Promise<PeerLink> {
  const code = normalizeCode(rawCode)
  if (!code) throw new PeerError('pairCodeWrong', 404)
  if (!isLanHost(host)) throw new PeerError('peerUnreachable')
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519')
  const pub = String(publicKey.export({ format: 'jwk' }).x)
  const { status, json } = await post(host, '/api/pair/code', JSON.stringify({ code, pub }), { 'content-type': 'application/json' }, 8000)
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
    return [...new Set([...this.link.hosts, ...cleanHosts(this.extraHosts())])]
  }

  /** Requête chiffrée. L'adresse qui répond passe en tête. Une réponse que
   *  notre clé n'ouvre pas vient d'une autre machine : adresse suivante. */
  async call<T = Record<string, unknown>>(purpose: string, route: string, obj: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    const key = unb64(this.link.keyB64)
    let last: PeerError = new PeerError('peerUnreachable')
    for (const host of this.hosts()) {
      const p = sealJSON(key, { ...obj, ts: Date.now(), jti: randomToken(12) }, this.aad(purpose))
      let r: { status: number; json: Record<string, unknown> }
      try {
        r = await post(host, route, JSON.stringify({ p }), { 'content-type': 'application/json', 'x-wd-device': this.link.id }, timeoutMs)
      } catch (e) {
        last = e as PeerError
        continue
      }
      if (r.status === 200 && typeof r.json.p === 'string') {
        try {
          const out = openJSON<T>(key, r.json.p, this.aad(purpose + ':res'))
          this.prefer(host)
          return out
        } catch {
          last = new PeerError('peerUnreachable')
          continue
        }
      }
      last = new PeerError(typeof r.json.code === 'string' ? r.json.code : r.json.error === 'daily_limit' ? 'dailyLimit' : 'internal', r.status)
      // refus d'une machine qui n'est peut-être pas la bonne : on essaie les
      // autres adresses ; une vraie réponse de transfert, elle, est définitive
      if (r.status !== 403 && r.status !== 404 && r.status !== 409) throw last
    }
    throw last
  }

  private prefer(host: string): void {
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

  async bye(): Promise<void> {
    await this.call('bye', '/api/phone/bye', {}, 3000)
  }

  /** Envoie un fichier ; rend le nom donné à l'arrivée. Reprend là où une
   *  coupure l'a laissé, jusqu'à 2 minutes sans que rien ne passe. */
  async sendFile(file: string, name: string, onProgress: (bytes: number, size: number) => void, signal?: AbortSignal): Promise<string> {
    const st = await fs.promises.stat(file)
    const size = st.size
    if (size <= 0) throw new PeerError('badSize')
    const chunks = Math.ceil(size / CHUNK_SIZE)
    // l'autre ordinateur peut demander une validation (60 s)
    const { transferId } = await this.call<{ transferId: string }>('init', '/api/phone/transfer/init', { meta: { name, size, chunkSize: CHUNK_SIZE, chunks, lastModified: st.mtimeMs } }, 75_000)
    if (!ID_RE.test(String(transferId))) throw new PeerError('internal')
    const fh = await fs.promises.open(file, 'r')
    const done = new Set<number>()
    let sent = 0
    let next = 0
    let lastOk = Date.now()
    const key = unb64(this.link.keyB64)
    const worker = async (): Promise<void> => {
      for (let n = next++; n < chunks; n = next++) {
        const len = Math.min(CHUNK_SIZE, size - n * CHUNK_SIZE)
        const buf = Buffer.allocUnsafe(len)
        let got = 0
        while (got < len) {
          const { bytesRead } = await fh.read(buf, got, len - got, n * CHUNK_SIZE + got)
          if (bytesRead === 0) throw new PeerError('fileChanged')
          got += bytesRead
        }
        const sealed = seal(key, buf, this.aad('chunk', `${transferId}|${n}`))
        for (let attempt = 0; ; attempt++) {
          if (signal?.aborted) throw new PeerError('cancelled')
          try {
            const host = this.hosts()[attempt % this.hosts().length]!
            const r = await post(host, `/api/phone/transfer/${transferId}/chunk/${n}`, Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength) as unknown as BodyInit, { 'content-type': 'application/octet-stream', 'x-wd-device': this.link.id }, 120_000)
            if (r.status === 200) {
              this.prefer(host)
              break
            }
            throw new PeerError(typeof r.json.code === 'string' ? r.json.code : 'internal', r.status)
          } catch (e) {
            const err = e as PeerError
            // refus net (disque plein, transfert expiré) : inutile d'insister
            if (err.status >= 400 && err.status !== 429 && err.status !== 503) throw err
            if (Date.now() - lastOk > 120_000) throw err
            await new Promise((r) => setTimeout(r, Math.min(5000, 300 * 2 ** attempt)))
          }
        }
        lastOk = Date.now()
        done.add(n)
        sent += len
        onProgress(sent, size)
      }
    }
    try {
      const results = await Promise.allSettled([worker(), worker(), worker()])
      const bad = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
      if (bad) throw bad.reason
      if (done.size !== chunks) throw new PeerError('internal')
    } finally {
      await fh.close()
    }
    const fin = await this.call<{ name?: string }>('finish', `/api/phone/transfer/${transferId}/finish`, { transferId }, 120_000)
    return typeof fin.name === 'string' ? fin.name : path.basename(file)
  }
}
