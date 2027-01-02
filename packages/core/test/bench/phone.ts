// Téléphone simulé pour le banc d'essai : chiffre et envoie comme les apps
// mobiles (4 morceaux de 8 Mo à la fois), lit les téléchargements.
import fs from 'node:fs'
import http from 'node:http'
import { webcrypto } from 'node:crypto'
import { hchacha } from '@noble/ciphers/chacha'
import { Gate, runFiles } from '../../src/webclient/sendpass.js'
import { openJSON, randomToken, sealJSON } from '../../src/crypto.js'

const CHUNK = 8 * 1024 * 1024
let id = ''
let key = new Uint8Array(32)
let port = 0
const agent = new http.Agent({ keepAlive: true, maxSockets: 8 })
const aad = (purpose: string, extra = '') => `wd1|${id}|${purpose}${extra ? '|' + extra : ''}`

function post(route: string, body: Buffer | string, type: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: route, method: 'POST', agent, headers: { 'content-type': type, 'x-wd-device': id, 'content-length': Buffer.byteLength(body) } }, resolve)
    r.on('error', reject)
    r.end(body)
  })
}
async function text(r: http.IncomingMessage): Promise<string> {
  let s = ''
  for await (const c of r) s += c
  if (r.statusCode !== 200) throw new Error(`${r.statusCode} ${s}`)
  return s
}
async function call(route: string, purpose: string, obj: object): Promise<any> {
  const r = await post(route, JSON.stringify({ p: sealJSON(key, { ...obj, ts: Date.now(), jti: randomToken(9) }, aad(purpose)) }), 'application/json')
  return openJSON(key, JSON.parse(await text(r)).p, aad(purpose + ':res'))
}

// chiffrement par WebCrypto (fils de libuv) : le téléphone simulé ne doit pas
// être ce qui limite la mesure
const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574])
const u32 = (b: Uint8Array) => new Uint32Array(new Uint8Array(b).buffer)
async function params(nonce: Uint8Array, a: string) {
  const sub = new Uint32Array(8)
  hchacha(SIGMA, u32(key), u32(nonce.subarray(0, 16)), sub)
  const k = await webcrypto.subtle.importKey('raw-secret' as never, new Uint8Array(sub.buffer), { name: 'ChaCha20-Poly1305' }, false, ['encrypt', 'decrypt'])
  const iv = new Uint8Array(12)
  iv.set(nonce.subarray(16), 4)
  return [{ name: 'ChaCha20-Poly1305', iv, additionalData: new TextEncoder().encode(a), tagLength: 128 }, k] as const
}
async function seal(plain: Uint8Array, a: string): Promise<Buffer> {
  const nonce = webcrypto.getRandomValues(new Uint8Array(24))
  const [alg, k] = await params(nonce, a)
  const ct = await webcrypto.subtle.encrypt(alg, k, plain as never)
  return Buffer.concat([nonce, new Uint8Array(ct)])
}

const ops: Record<string, (m: any) => Promise<unknown>> = {
  pair: async (m) => {
    port = m.port
    const [i, k] = m.url.split('#')[1].split('.')
    id = i
    key = new Uint8Array(Buffer.from(k, 'base64url'))
    const h = await call('/api/phone/hello', 'hello', { deviceLabel: 'iPhone du banc', platform: 'iphone' })
    if (h.newKey) key = new Uint8Array(Buffer.from(h.newKey, 'base64url'))
  },
  upload: async (m) => {
    const size = fs.statSync(m.file).size
    const chunks = Math.ceil(size / CHUNK)
    const { transferId } = await call('/api/phone/transfer/init', 'init', { meta: { name: 'gros du tel.bin', size, chunkSize: CHUNK, chunks } })
    const fh = await fs.promises.open(m.file)
    let next = 0
    const lane = async () => {
      for (let n = next++; n < chunks; n = next++) {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - n * CHUNK))
        await fh.read(buf, 0, buf.length, n * CHUNK)
        await text(await post(`/api/phone/transfer/${transferId}/chunk/${n}`, await seal(buf, aad('chunk', `${transferId}|${n}`)), 'application/octet-stream'))
      }
    }
    await Promise.all([lane(), lane(), lane(), lane()])
    await fh.close()
    await call(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
  },
  // lot de photos, comme la page web : `together` ou une par une ; `wait` :
  // aller-retour du wifi ajouté à chaque demande
  batch: async (m) => {
    const photo = Buffer.alloc(m.bytes, 7)
    const lag = () => new Promise((r) => setTimeout(r, m.wait))
    const gate = new Gate(4)
    const one = async (i: number) => {
      const chunks = Math.ceil(m.bytes / CHUNK)
      await lag()
      const { transferId } = await call('/api/phone/transfer/init', 'init', { meta: { name: `lot ${i}.jpg`, size: m.bytes, chunkSize: CHUNK, chunks } })
      await Promise.all(
        Array.from({ length: chunks }, (_, n) =>
          gate.run(async () => {
            const sealed = await seal(photo.subarray(n * CHUNK, (n + 1) * CHUNK), aad('chunk', `${transferId}|${n}`))
            await lag()
            await text(await post(`/api/phone/transfer/${transferId}/chunk/${n}`, sealed, 'application/octet-stream'))
          })
        )
      )
      await lag()
      await call(`/api/phone/transfer/${transferId}/finish`, 'finish', { transferId })
      return true
    }
    if (m.together) await runFiles(m.count, () => m.bytes > 4 * CHUNK, one)
    else for (let i = 0; i < m.count; i++) await one(i)
  },
  // sans `out` : compte seulement les octets (mesure du PC) ; avec : déchiffre et écrit
  download: async (m) => {
    const r = await post(`/api/phone/outbox/${m.itemId}/download`, JSON.stringify({ p: sealJSON(key, { itemId: m.itemId, ts: Date.now(), jti: randomToken(9) }, aad('download')) }), 'application/json')
    if (r.statusCode !== 200) throw new Error(await text(r))
    if (!m.out) {
      let n = 0
      for await (const c of r) n += (c as Buffer).length
      return n
    }
    const fd = fs.openSync(m.out, 'w')
    let acc: Buffer[] = []
    let have = 0
    let i = 0
    for await (const c of r) {
      acc.push(c as Buffer)
      have += (c as Buffer).length
      if (have < 4) continue
      if (acc[0]!.length < 4) acc = [Buffer.concat(acc)]
      if (have < 4 + acc[0]!.readUInt32BE(0)) continue
      let buf = Buffer.concat(acc)
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0)
        const [alg, k] = await params(buf.subarray(4, 28), aad('dl', `${m.itemId}|${i++}`))
        fs.writeSync(fd, new Uint8Array(await webcrypto.subtle.decrypt(alg, k, buf.subarray(28, 4 + len) as never)))
        buf = buf.subarray(4 + len)
      }
      acc = buf.length ? [buf] : []
      have = buf.length
    }
    fs.closeSync(fd)
  },
}
process.on('message', (m: any) => {
  void ops[m.op]!(m).then(
    (out) => process.send!({ id: m.id, out }),
    (e) => process.send!({ id: m.id, error: String((e as Error).stack ?? e) })
  )
})
