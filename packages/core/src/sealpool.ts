// Chiffrement des gros morceaux hors du fil principal.
//
// Le fil principal porte aussi la fenêtre de l'app, la page des téléphones et
// le réseau : y chiffrer 8 Mo le fige à chaque morceau. Ici, de un à quatre
// fils (worker_threads) lisent le disque et chiffrent, ou déchiffrent et
// écrivent ; le fil principal ne fait plus que passer les octets au réseau.
//
// Moteurs, dans l'ordre, chacun vérifié sur un vecteur publié avant de servir :
//  - 'native'    : chacha20-poly1305 d'OpenSSL (Node) ;
//  - 'webcrypto' : ChaCha20-Poly1305 de crypto.subtle. C'est lui qui sert dans
//    Electron, dont node:crypto (BoringSSL) n'a pas ce chiffrement alors que
//    son WebCrypto l'a, en code natif ;
//  - 'wasm'      : le module de xchacha-wasm.ts.
// Sans fil possible, ou pour un petit morceau, tout se fait sur le fil
// principal (crypto.ts), avec les mêmes octets.
//
// Les fils naissent au premier gros morceau et s'arrêtent après quelques
// secondes sans travail : rien ne tourne au repos. Leur code est une chaîne
// (eval) : aucun fichier de plus à copier dans l'app empaquetée.
import fs from 'node:fs'
import os from 'node:os'
import { Worker } from 'node:worker_threads'
import { aeadChoice, open as openInline, seal as sealInline } from './crypto.js'
import { XCHACHA_WASM_B64 } from './xchacha-wasm-bin.js'

/** En dessous, l'aller-retour vers un fil coûte plus que le chiffrement. */
const INLINE_MAX = 256 * 1024
const IDLE_STOP_MS = 8_000
const READY_TIMEOUT_MS = 10_000

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs')
const crypto = require('node:crypto')
// WebCrypto annonce ChaCha20-Poly1305 comme expérimental : sans intérêt pour
// la personne, et chaque moteur est vérifié ci-dessous avant de servir
process.emitWarning = () => {}

const rotl = (v, n) => (v << n) | (v >>> (32 - n))
function subkey(key, nonce) {
  const k = new DataView(key.buffer, key.byteOffset, 32)
  const n = new DataView(nonce.buffer, nonce.byteOffset, 24)
  const x = new Int32Array(16)
  x[0] = 0x61707865; x[1] = 0x3320646e; x[2] = 0x79622d32; x[3] = 0x6b206574
  for (let i = 0; i < 8; i++) x[4 + i] = k.getInt32(4 * i, true)
  for (let i = 0; i < 4; i++) x[12 + i] = n.getInt32(4 * i, true)
  const q = (a, b, c, d) => {
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 16)
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 12)
    x[a] += x[b]; x[d] = rotl(x[d] ^ x[a], 8)
    x[c] += x[d]; x[b] = rotl(x[b] ^ x[c], 7)
  }
  for (let i = 0; i < 10; i++) {
    q(0, 4, 8, 12); q(1, 5, 9, 13); q(2, 6, 10, 14); q(3, 7, 11, 15)
    q(0, 5, 10, 15); q(1, 6, 11, 12); q(2, 7, 8, 13); q(3, 4, 9, 14)
  }
  const out = new DataView(new ArrayBuffer(32))
  for (let i = 0; i < 4; i++) { out.setInt32(4 * i, x[i], true); out.setInt32(16 + 4 * i, x[12 + i], true) }
  const iv = new Uint8Array(12)
  iv.set(nonce.subarray(16, 24), 4)
  return { sub: new Uint8Array(out.buffer), iv }
}

// seal(clé, nonce, aad, clair) -> morceaux à la suite (chiffré puis tag)
// open(clé, nonce, aad, chiffré+tag) -> clair, ou null si le tag est faux
const makers = {
  native() {
    if (!crypto.getCiphers().includes('chacha20-poly1305')) return null
    return {
      async seal(key, nonce, aad, plain) {
        const { sub, iv } = subkey(key, nonce)
        const c = crypto.createCipheriv('chacha20-poly1305', sub, iv, { authTagLength: 16 })
        c.setAAD(aad, { plaintextLength: plain.length })
        const ct = c.update(plain)
        c.final()
        return [ct, c.getAuthTag()]
      },
      async open(key, nonce, aad, data) {
        const { sub, iv } = subkey(key, nonce)
        const len = data.length - 16
        const d = crypto.createDecipheriv('chacha20-poly1305', sub, iv, { authTagLength: 16 })
        d.setAAD(aad, { plaintextLength: len })
        d.setAuthTag(data.subarray(len))
        const plain = d.update(data.subarray(0, len))
        try { d.final() } catch { plain.fill(0); return null }
        return plain
      },
    }
  },
  webcrypto() {
    const s = crypto.webcrypto.subtle
    const name = 'ChaCha20-Poly1305'
    const prep = async (key, nonce, aad, use) => {
      const { sub, iv } = subkey(key, nonce)
      return [{ name, iv, additionalData: aad, tagLength: 128 }, await s.importKey('raw-secret', sub, { name }, false, [use])]
    }
    return {
      async seal(key, nonce, aad, plain) {
        const [alg, k] = await prep(key, nonce, aad, 'encrypt')
        return [new Uint8Array(await s.encrypt(alg, k, plain))]
      },
      async open(key, nonce, aad, data) {
        const [alg, k] = await prep(key, nonce, aad, 'decrypt')
        try {
          return new Uint8Array(await s.decrypt(alg, k, data))
        } catch (e) {
          if (e && e.name === 'OperationError') return null
          throw e
        }
      },
    }
  },
  wasm() {
    const PAGE = 65536, KEY = PAGE, AAD = PAGE + 64
    const memory = new WebAssembly.Memory({ initial: 4 })
    const inst = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(workerData.wasm, 'base64')), {
      env: {
        __linear_memory: memory,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, PAGE),
        __indirect_function_table: new WebAssembly.Table({ initial: 0, element: 'anyfunc' }),
      },
    })
    const load = (key, nonce, aad, data) => {
      const at = (AAD + aad.length + 15) & ~15
      const need = at + 24 + data.length + 16 - memory.buffer.byteLength
      if (need > 0) memory.grow(Math.ceil(need / PAGE))
      const m = new Uint8Array(memory.buffer)
      m.set(key, KEY); m.set(aad, AAD); m.set(nonce, at); m.set(data, at + 24)
      return [m, at]
    }
    return {
      async seal(key, nonce, aad, plain) {
        const [m, at] = load(key, nonce, aad, plain)
        inst.exports.xcp_seal(KEY, at, AAD, aad.length, at + 24, plain.length, at + 24)
        m.fill(0, KEY, KEY + 32)
        return [m.slice(at + 24, at + 24 + plain.length + 16)]
      },
      // le clair rendu est une vue sur la mémoire du module : écrit avant le
      // morceau suivant, jamais gardé
      async open(key, nonce, aad, data) {
        const [m, at] = load(key, nonce, aad, data)
        const len = data.length - 16
        const rc = inst.exports.xcp_open(KEY, at, AAD, aad.length, at + 24, len, at + 24)
        m.fill(0, KEY, KEY + 32)
        return rc === 0 ? m.subarray(at + 24, at + 24 + len) : null
      },
    }
  },
}

// vecteur publié (draft-irtf-cfrg-xchacha, A.3.1), aller-retour, tag modifié refusé
async function works(e) {
  const key = Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex')
  const nonce = Buffer.from('404142434445464748494a4b4c4d4e4f5051525354555657', 'hex')
  const aad = Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex')
  const plain = Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.")
  const want = 'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216' +
    'cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e' +
    'c0875924c1c7987947deafd8780acf49'
  const sealed = Buffer.concat(await e.seal(key, nonce, aad, plain))
  if (sealed.toString('hex') !== want) return false
  const back = await e.open(key, nonce, aad, sealed)
  if (!back || !Buffer.from(back).equals(plain)) return false
  sealed[3] ^= 1
  return (await e.open(key, nonce, aad, sealed)) === null
}

async function choose() {
  for (const name of workerData.engines) {
    try {
      const e = makers[name]()
      if (e && (await works(e))) return [name, e]
    } catch {}
  }
  return ['', null]
}

let scratch = Buffer.alloc(0)
function read(fd, pos, len) {
  if (scratch.length < len) scratch = Buffer.allocUnsafeSlow(len)
  for (let got = 0; got < len; ) {
    const n = fs.readSync(fd, scratch, got, len - got, pos + got)
    if (n === 0) throw Object.assign(new Error('fichier raccourci'), { code: 'SHORT_READ' })
    got += n
  }
  return scratch.subarray(0, len)
}
function write(fd, buf, pos) {
  for (let done = 0; done < buf.length; ) done += fs.writeSync(fd, buf, done, buf.length - done, pos + done)
}
// un tampon dont il est seul propriétaire se donne sans copie
const own = (u) => (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? new Uint8Array(u.buffer) : new Uint8Array(u))

// rend tout de suite la mémoire d'un tampon de 8 Mo, sans attendre le
// ramasse-miettes (sinon il s'en empile des centaines de Mo) ; une vue sur une
// mémoire plus grande (module WebAssembly) ne se rend pas
const release = (u) => {
  try { if (u.byteLength > 65536 && u.byteLength === u.buffer.byteLength) u.buffer.transfer(0) } catch {}
}

void choose().then(([name, engine]) => {
  parentPort.on('message', async (j) => {
    try {
      const aad = Buffer.from(j.aad)
      if (j.op === 'seal') {
        const nonce = new Uint8Array(24)
        crypto.randomFillSync(nonce)
        const parts = [nonce, ...(await engine.seal(j.key, nonce, aad, read(j.fd, j.pos, j.len)))].map(own)
        return parentPort.postMessage({ parts }, parts.map((p) => p.buffer))
      }
      const nonce = j.data.subarray(0, 24)
      const body = j.data.subarray(24)
      for (let i = 0; i < j.keys.length; i++) {
        const plain = await engine.open(j.keys[i], nonce, aad, body)
        if (!plain) continue
        release(j.data)
        write(j.fd, plain, j.pos)
        release(plain)
        return parentPort.postMessage({ used: i })
      }
      parentPort.postMessage({ used: -1 })
    } catch (e) {
      parentPort.postMessage({ error: String((e && e.message) || e), code: e && e.code })
    }
  })
  parentPort.postMessage({ ready: name })
})
`

type Job = { op: 'seal'; fd: number; pos: number; len: number; key: Uint8Array; aad: string } | { op: 'open'; fd: number; pos: number; data: Uint8Array; keys: Uint8Array[]; aad: string }
interface Reply {
  ready?: string
  parts?: Uint8Array[]
  used?: number
  error?: string
  code?: string
}
interface Task {
  job: Job
  done: (r: Reply) => void
  fail: (e: Error) => void
}
interface Slot {
  worker: Worker
  ready: boolean
  task: Task | null
}

class SealPool {
  private slots: Slot[] = []
  private queue: Task[] = []
  private idle: ReturnType<typeof setTimeout> | null = null
  private choice = ''
  /** aucun fil ne marche ici : tout se fait sur le fil principal */
  private broken = false
  engine = ''

  constructor(private max: number) {}

  /** Peut-on confier un morceau aux fils ? */
  usable(): boolean {
    const want = aeadChoice()
    if (want !== this.choice && this.queue.length === 0 && this.slots.every((s) => !s.task)) {
      this.stop()
      this.choice = want
      this.broken = false
    }
    return !this.broken && want !== 'noble'
  }

  run(job: Job): Promise<Reply> {
    return new Promise((done, fail) => {
      this.queue.push({ job, done, fail })
      this.pump()
    })
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    for (const s of this.slots.splice(0)) void s.worker.terminate()
    // plus de fil pour les prendre : refusés tout de suite, jamais laissés en attente
    for (const t of this.queue.splice(0)) t.fail(new Error('fil arrêté'))
  }

  private pump(): void {
    if (this.idle) clearTimeout(this.idle)
    this.idle = null
    for (const s of this.slots) {
      if (!s.ready || s.task) continue
      const task = this.queue.shift()
      if (!task) break
      s.task = task
      try {
        s.worker.postMessage(task.job, task.job.op === 'open' ? [task.job.data.buffer as ArrayBuffer] : [])
      } catch (e) {
        s.task = null
        task.fail(e as Error)
      }
    }
    // un fil de plus seulement si ceux qui existent ne suffisent pas
    const starting = this.slots.filter((s) => !s.ready).length
    if (this.queue.length > starting && this.slots.length < this.max && !this.broken) this.spawn()
    if (this.queue.length === 0 && this.slots.length > 0 && this.slots.every((s) => !s.task)) {
      this.idle = setTimeout(() => this.stop(), IDLE_STOP_MS)
      this.idle.unref?.()
    }
  }

  private spawn(): void {
    const engines = this.choice === 'auto' ? ['native', 'webcrypto', 'wasm'] : [this.choice]
    let worker: Worker
    try {
      worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { engines, wasm: XCHACHA_WASM_B64 }, execArgv: [], env: {} })
    } catch {
      return this.giveUp()
    }
    const slot: Slot = { worker, ready: false, task: null }
    this.slots.push(slot)
    worker.unref()
    const late = setTimeout(() => lost(new Error('fil trop lent à démarrer')), READY_TIMEOUT_MS)
    late.unref?.()
    let gone = false
    const lost = (e: Error) => {
      clearTimeout(late)
      if (gone) return
      gone = true
      const i = this.slots.indexOf(slot)
      if (i >= 0) this.slots.splice(i, 1)
      void worker.terminate()
      slot.task?.fail(e)
      slot.task = null
      // arrêté exprès : rien d'autre à faire, les fils resserviront au besoin
      if (i < 0) return
      // jamais prêt : inutile d'en relancer. Perdu en route : un autre naîtra.
      if (!slot.ready && this.slots.length === 0) this.giveUp()
      else this.pump()
    }
    worker.on('error', lost)
    worker.on('exit', () => lost(new Error('fil arrêté')))
    worker.on('message', (r: Reply) => {
      if (r.ready !== undefined) {
        clearTimeout(late)
        if (!r.ready) return lost(new Error('aucun moteur'))
        slot.ready = true
        this.engine = r.ready
      } else {
        const t = slot.task
        slot.task = null
        t?.done(r)
      }
      this.pump()
    })
  }

  private giveUp(): void {
    this.broken = true
    for (const t of this.queue.splice(0)) void inline(t.job).then(t.done, t.fail)
  }
}

const readAt = async (fd: number, pos: number, len: number): Promise<Uint8Array> => {
  const buf = Buffer.allocUnsafe(len)
  for (let got = 0; got < len; ) {
    const n = await new Promise<number>((ok, no) => fs.read(fd, buf, got, len - got, pos + got, (e, r) => (e ? no(e) : ok(r))))
    if (n === 0) throw Object.assign(new Error('fichier raccourci'), { code: 'SHORT_READ' })
    got += n
  }
  return buf
}
const writeAt = async (fd: number, buf: Uint8Array, pos: number): Promise<void> => {
  for (let done = 0; done < buf.length; )
    done += await new Promise<number>((ok, no) => fs.write(fd, buf, done, buf.length - done, pos + done, (e, w) => (e ? no(e) : ok(w))))
}

/** Même travail sur le fil principal (petits morceaux, secours). */
async function inline(job: Job): Promise<Reply> {
  if (job.op === 'seal') return { parts: [sealInline(job.key, await readAt(job.fd, job.pos, job.len), job.aad)] }
  for (const [i, key] of job.keys.entries()) {
    let plain: Uint8Array
    try {
      plain = openInline(key, job.data, job.aad)
    } catch {
      continue
    }
    await writeAt(job.fd, plain, job.pos)
    return { used: i }
  }
  return { used: -1 }
}

const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
const pool = new SealPool(Math.max(1, Math.min(4, cores - 1)))

async function run(job: Job, size: number): Promise<Reply> {
  const r = await (size > INLINE_MAX && pool.usable() ? pool.run(job) : inline(job))
  if (r.error !== undefined) throw Object.assign(new Error(r.error), { code: r.code })
  return r
}

/** Lit `len` octets du fichier ouvert et les chiffre. Rend des morceaux à
 *  envoyer à la suite : nonce, chiffré, tag (même format que crypto.seal).
 *  Erreur de code 'SHORT_READ' si le fichier a raccourci. */
export async function sealFromFile(fd: number, pos: number, len: number, key: Uint8Array, aad: string): Promise<Uint8Array[]> {
  return (await run({ op: 'seal', fd, pos, len, key, aad }, len)).parts!
}

/** Déchiffre un morceau et l'écrit à sa place, seulement si son tag est juste.
 *  Rend l'indice de la clé qui l'ouvre, ou -1 (rien n'est écrit). `data` doit
 *  être seul dans son ArrayBuffer : il est donné au fil, et vide ensuite. */
export async function openToFile(fd: number, pos: number, data: Uint8Array, keys: Uint8Array[], aad: string): Promise<number> {
  if (data.length < 40) return -1
  return (await run({ op: 'open', fd, pos, data, keys, aad }, data.length)).used!
}

/** Rend tout de suite la mémoire d'un morceau parti, sans attendre le
 *  ramasse-miettes. À n'appeler qu'une fois l'écriture confirmée. */
export function freePart(p: Uint8Array): void {
  const b = p.buffer as ArrayBuffer & { transfer?: (n: number) => ArrayBuffer }
  try {
    if (p.byteLength > INLINE_MAX && p.byteLength === b.byteLength) b.transfer?.(0)
  } catch {
    // tampon partagé : le ramasse-miettes s'en chargera
  }
}

/** Moteur des fils (diagnostic, tests) ; vide tant qu'aucun n'a servi. */
export const poolEngine = (): string => pool.engine

/** Arrête les fils tout de suite (fermeture de l'app, tests). */
export const stopSealPool = (): void => pool.stop()
