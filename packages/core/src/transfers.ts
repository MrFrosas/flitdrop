import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Config } from './config.js'
import type { Device } from './pairing.js'
import { History } from './history.js'
import { Hub } from './events.js'
import { randomToken } from './crypto.js'
import { openToFile } from './sealpool.js'
import type { TransferActivity } from './activity.js'
import { sanitizeFilename, reserveUniquePath } from './util.js'
import { markFolderFromOutside, markFromOutside } from './quarantine.js'
import { unzipFolder } from './zip.js'
import {
  CHUNK_SIZE,
  MAX_ACTIVE_TRANSFERS_PER_DEVICE,
  TRANSFER_IDLE_TIMEOUT_MS,
  TRANSFER_KEEP_MS,
} from './constants.js'

// Reprise. Chaque transfert a deux fichiers dans <réception>/.tmp :
//   <id>.part  les octets, chaque morceau à sa place ;
//   <id>.json  la liste des morceaux reçus, réécrite toutes les 4 s environ.
// Un morceau n'y est noté qu'après un datasync du .part (Windows : voir `disk`
// plus bas) : après un plantage ou
// une coupure de courant, on redemande au pire les dernières secondes, jamais
// on ne croit avoir ce qui n'est pas sur le disque. L'expéditeur retrouve son
// transfert par son identifiant, ou par le `resume` qu'il a choisi.

// morceaux qu'un appareil envoie à la fois, au plus (4 pour un téléphone, 6
// pour un ordinateur) : borne des octets en route comptés dans la progression
const MAX_INFLIGHT_CHUNKS = 6
// sans un octet depuis ce délai, un transfert ne compte plus dans le plafond
// de transferts simultanés de son appareil
const PAUSED_AFTER_MS = 20_000
const FIRST_SAVE_MS = 1000
const SAVE_EVERY_MS = 4000
/** Forcer l'écriture physique (datasync) à chaque note arrête tout l'envoi 2 à
 *  3 s sur le disque dur d'un PC Windows : 1 Go passait de 10 à 19 s. Là, la note se
 *  prend sans attendre : un plantage de l'app ne perd rien, Windows a déjà les
 *  octets. Pour une vraie coupure de courant, la note dit aussi ce qui était
 *  reçu depuis au moins une minute (`safe`), donc sur le disque : si la
 *  machine a redémarré depuis, seuls ces morceaux comptent. */
export const disk = {
  lazy: process.platform === 'win32',
  safeAfterMs: 60_000,
  bootAt: (): number => Date.now() - os.uptime() * 1000,
}
// au-delà, un fichier est poussé jusqu'au disque avant d'être dit arrivé
const FLUSH_FIRST = 32 * 1024 * 1024
// bornes de ce qui peut attendre une reprise, tous appareils confondus
const MAX_KEPT = 100
const MAX_KEPT_BYTES = 200 * 1024 ** 3
// un découpage en miettes ferait enfler la liste des morceaux sans raison
const MAX_CHUNKS = 200_000
// transferts finis dont on retient le nom : une confirmation perdue en route
// se redemande sans renvoyer le fichier
const DONE_KEEP_MS = 24 * 60 * 60 * 1000
const DONE_MAX = 300
const DONE_FILE = 'done.json'
const RESUME_RE = /^[A-Za-z0-9_-]{16,64}$/
const TID_RE = /^[A-Za-z0-9_-]{8,40}$/

export interface TransferMeta {
  name: string
  size: number
  mime?: string
  chunks: number
  chunkSize: number
  /** date du fichier sur le téléphone (ms, File.lastModified), facultative :
   *  sert à ranger photos et vidéos par mois (Flitdrop Pro) */
  lastModified?: number
  /** choisi par l'expéditeur, toujours le même pour le même fichier : retrouve
   *  un transfert incomplet, même après un redémarrage d'un côté ou de l'autre */
  resume?: string
  /** dossier réuni en .zip par un autre ordinateur : rouvert à l'arrivée */
  folder?: boolean
}

/** Début d'un transfert : neuf, ou repris avec les morceaux déjà écrits. */
export interface TransferStart {
  id: string
  have: number[]
  resumed: boolean
}

/** Transfert terminé il y a peu. */
export interface DoneTransfer {
  deviceId: string
  name: string
  size: number
  chunks: number
  at: number
  resume?: string
  /** la réponse à « fini » n'a pas pu partir : l'expéditeur ne le sait pas */
  unacked?: boolean
}

export interface Transfer {
  id: string
  deviceId: string
  deviceName: string
  name: string
  size: number
  mime?: string
  /** date du fichier sur le téléphone (ms), si elle a été envoyée */
  lastModified?: number
  chunks: number
  chunkSize: number
  received: number
  bytes: number
  /** octets de morceaux en cours de réception (pas encore écrits) : la page
   *  du PC montre la progression et la vitesse sans attendre 8 Mo complets */
  inflight?: number
  /** adresses d'où au moins un morceau de ce transfert a été accepté
   *  (déchiffré) : seuls leurs octets en route comptent dans la progression,
   *  un corps forgé par un autre appareil du wifi ne fait rien bouger */
  trustedFrom?: Set<string>
  /** indices déjà écrits : permet un envoi PARALLÈLE (hors ordre) tout en
   *  restant idempotent et vérifiable à la reprise. */
  have: Set<number>
  /** morceaux en cours de déchiffrement et d'écriture */
  busy: Map<number, Promise<number>>
  resume?: string
  folder?: boolean
  /** en pause depuis longtemps : plus montré en cours, fichier refermé */
  parked?: boolean
  /** déjà compté comme réussi (limite du jour, statistiques) */
  counted?: boolean
  finishing?: Promise<string>
  saveTimer?: ReturnType<typeof setTimeout>
  saving?: Promise<void>
  savedAt?: number
  /** notes prises sans datasync, de la plus ancienne à la plus récente */
  notes?: { at: number; have: [number, number][] }[]
  tmpPath: string
  status: 'active' | 'done' | 'error'
  startedAt: number
  lastActivity: number
  historyId: string
  // statistiques : dernier code d'erreur vu (raison de l'échec si le transfert
  // expire ensuite) et échec déjà compté (un transfert = un seul échec compté).
  lastErrorKey?: string
  lastErrorStatus?: number
  failCounted?: boolean
}

/** Cause d'un échec d'écriture, pour un message utile au téléphone et dans les
 *  statistiques : disque plein, dossier interdit (droits, disque en lecture
 *  seule, « Dossiers protégés » de Windows Defender), ou autre. */
export function diskErrorKey(e: unknown): 'diskFull' | 'diskDenied' | 'diskWrite' {
  const code = (e as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'diskFull'
  if (code === 'EPERM' || code === 'EACCES' || code === 'EROFS') return 'diskDenied'
  return 'diskWrite'
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code = 400,
    // clé d'erreur stable, localisée côté client (i18n).
    readonly key = 'internal'
  ) {
    super(message)
  }
}

/** Indices en intervalles [premier, dernier] : 5 Go tiennent en quelques octets. */
export function toRanges(have: Iterable<number>): [number, number][] {
  const out: [number, number][] = []
  for (const n of [...have].sort((a, b) => a - b)) {
    const last = out[out.length - 1]
    if (last && n === last[1] + 1) last[1] = n
    else out.push([n, n])
  }
  return out
}

const unlink = (file: string) => fs.promises.unlink(file).catch(() => {})
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.())

/** Renomme, en insistant un peu : sous Windows, un antivirus qui examine le
 *  fichier tout juste écrit fait échouer le renommage un instant. D'un disque
 *  à l'autre (dossier de réception changé en route), on copie. */
async function moveFile(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      // d'un seul trait avec la réservation du nom : personne ne voit passer
      // un fichier vide dans le dossier
      return fs.renameSync(from, to)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EXDEV') {
        await fs.promises.copyFile(from, to)
        return void (await unlink(from))
      }
      if (process.platform !== 'win32' || i >= 6 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw e
      await sleep(100 * 2 ** i)
    }
  }
}

export class TransferManager {
  private active = new Map<string, Transfer>()
  /** débuts de transfert acceptés mais pas encore inscrits (validation sur
   *  le PC, ouverture du fichier temporaire), par appareil : comptés dès le
   *  contrôle, avant toute attente. Sans eux, des débuts lancés en parallèle
   *  passaient tous le plafond par appareil et la limite du jour (Flitdrop
   *  Pro) avant que le premier ne soit inscrit. */
  private pending = new Map<string, number>()
  /** les mêmes, par `resume` : un début redemandé pendant que le PC attend la
   *  validation rejoint le premier au lieu d'en ouvrir un deuxième */
  private opening = new Map<string, Promise<Transfer>>()
  private done = new Map<string, DoneTransfer>()
  private doneTimer: ReturnType<typeof setTimeout> | null = null
  private handles = new Map<string, Promise<fs.promises.FileHandle>>()
  private lastProgressPush = new Map<string, number>()
  private lastProgressBytes = new Map<string, number>()
  private sweepTimer: ReturnType<typeof setTimeout> | null = null
  private sweepCalm = false
  private closing = false
  private loaded = false
  private flushing: Promise<void> = Promise.resolve()
  /** Transferts interrompus relus du disque : à attendre avant d'écouter. */
  readonly ready: Promise<void>
  /** Posé par le serveur quand la validation manuelle est activée. */
  approvalHook: ((info: { deviceName: string; name: string; size: number }) => Promise<boolean>) | null = null
  /** Posé par le serveur : un transfert a échoué (statistiques anonymes). */
  failureHook: ((t: Transfer, status: number, reason: string) => void) | null = null
  /** Posé par le serveur : dossier où ranger ce fichier (Flitdrop Pro : un
   *  dossier par mois pour les photos et vidéos). Absent : le dossier de
   *  réception, comme avant. */
  folderFor: ((t: Transfer) => string) | null = null
  /** Posé par le serveur : le dossier de réception est-il encore là ? */
  beforeBegin: (() => void) | null = null
  /** Posé par le serveur : cet appareil est-il toujours appairé ? */
  deviceKnown: ((id: string) => boolean) | null = null
  /** Place libre et taille du disque de réception (remplacé dans les tests). */
  diskSpace: (dir: string) => Promise<{ free: number; total: number } | null> = async (dir) => {
    try {
      const s = await fs.promises.statfs(dir)
      return { free: s.bavail * s.bsize, total: s.blocks * s.bsize }
    } catch {
      return null
    }
  }

  constructor(
    private getCfg: () => Config,
    private history: History,
    private hub: Hub,
    // activité des transferts (PC gardé éveillé, progression sur l'icône)
    private activity?: TransferActivity
  ) {
    this.ready = this.restore().finally(() => {
      this.loaded = true
      this.scheduleSweep()
    })
  }

  private tmpDir(): string {
    return path.join(this.getCfg().downloadDir, '.tmp')
  }
  private statePath(t: Transfer): string {
    return t.tmpPath.replace(/\.part$/, '.json')
  }

  // ---------- état sur le disque ----------

  /** Relit les transferts interrompus. Ce qui est illisible, trop vieux ou
   *  sans état est effacé : ça ne ferait que remplir le disque. */
  private async restore(): Promise<void> {
    const dir = this.tmpDir()
    let names: string[]
    try {
      names = await fs.promises.readdir(dir)
    } catch {
      return // pas encore de dossier temporaire
    }
    try {
      const list = JSON.parse(await fs.promises.readFile(path.join(dir, DONE_FILE), 'utf8')) as [string, DoneTransfer][]
      for (const [id, d] of list) if (Date.now() - d.at < DONE_KEEP_MS) this.done.set(id, d)
    } catch {
      // aucun
    }
    const kept = new Set<string>()
    for (const n of names) {
      if (!n.endsWith('.json') || n === DONE_FILE) continue
      const id = n.slice(0, -5)
      const t = await this.readState(dir, id).catch(() => null)
      if (!t) {
        await unlink(path.join(dir, n))
        continue
      }
      kept.add(id)
      // appareil inconnu : peut-être celui d'un autre Flitdrop qui reçoit dans
      // le même dossier ; ses fichiers s'effacent seulement une fois trop vieux
      if (!this.deviceKnown || this.deviceKnown(t.deviceId)) this.active.set(id, t)
    }
    for (const n of names) {
      const id = n.replace(/\.(?:part|json\.new)$/, '')
      if (id === n || kept.has(id) || this.active.has(id)) continue
      const file = path.join(dir, n)
      const age = await fs.promises.stat(file).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age > 10 * 60_000) await unlink(file)
    }
  }

  private async readState(dir: string, id: string): Promise<Transfer | null> {
    const s = JSON.parse(await fs.promises.readFile(path.join(dir, `${id}.json`), 'utf8')) as Record<string, unknown> & { have?: unknown }
    const int = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : NaN)
    const size = int(s.size)
    const chunkSize = int(s.chunkSize)
    const chunks = int(s.chunks)
    const lastActivity = int(s.lastActivity)
    if (s.v !== 1 || s.id !== id || !TID_RE.test(id) || typeof s.deviceId !== 'string') return null
    if (!(chunkSize > 0) || chunkSize > CHUNK_SIZE || chunks !== Math.ceil(size / chunkSize) || chunks > MAX_CHUNKS) return null
    if (!(Date.now() - lastActivity < TRANSFER_KEEP_MS) || !Array.isArray(s.have)) return null
    const tmpPath = path.join(dir, `${id}.part`)
    const onDisk = (await fs.promises.stat(tmpPath)).size
    const have = new Set<number>()
    let bytes = 0
    const rebooted = Array.isArray(s.safe) && !((s.savedAt as number) >= disk.bootAt())
    for (const r of (rebooted ? s.safe : s.have) as unknown[]) {
      const [a, b] = Array.isArray(r) ? r.map(int) : []
      if (!(a! <= b!) || b! >= chunks) return null
      for (let n = a!; n <= b!; n++) {
        const end = Math.min(size, (n + 1) * chunkSize)
        // un .part plus court que prévu : ce morceau est à redemander
        if (end > onDisk || have.has(n)) continue
        have.add(n)
        bytes += end - n * chunkSize
      }
    }
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined)
    return {
      id,
      deviceId: s.deviceId,
      deviceName: str(s.deviceName, 64) ?? '',
      name: sanitizeFilename(s.name),
      size,
      mime: str(s.mime, 100),
      lastModified: typeof s.lastModified === 'number' ? s.lastModified : undefined,
      chunks,
      chunkSize,
      received: have.size,
      bytes,
      have,
      busy: new Map(),
      resume: typeof s.resume === 'string' && RESUME_RE.test(s.resume) ? s.resume : undefined,
      folder: s.folder === true,
      tmpPath,
      status: 'active',
      // l'historique dit déjà « coupé » : la reprise le remettra en cours
      parked: true,
      startedAt: int(s.startedAt) || Date.now(),
      lastActivity,
      savedAt: Date.now(),
      // ce qui était sûr le reste ; la suite le devient avec le temps
      notes: Array.isArray(s.safe) && !rebooted ? [{ at: 0, have: s.safe as [number, number][] }, { at: int(s.savedAt) || Date.now(), have: toRanges(have) }] : [{ at: 0, have: toRanges(have) }],
      historyId: str(s.historyId, 40) ?? '',
    }
  }

  private saveSoon(t: Transfer): void {
    if (t.saveTimer || t.status !== 'active' || t.finishing || this.closing) return
    const wait = t.savedAt === undefined ? FIRST_SAVE_MS : Math.max(0, t.savedAt + SAVE_EVERY_MS - Date.now())
    t.saveTimer = setTimeout(() => {
      t.saveTimer = undefined
      if (t.saving) return void t.saving.then(() => this.saveSoon(t))
      void this.save(t)
    }, wait)
    t.saveTimer.unref?.()
  }

  /** Note sur le disque les morceaux reçus, une fois leurs octets à l'abri. */
  private save(t: Transfer, maxWaitMs = 0): Promise<void> {
    const run = async () => {
      const have = toRanges(t.have)
      let safe: [number, number][] | undefined
      try {
        if (disk.lazy) {
          const now = Date.now()
          const notes = (t.notes ??= [])
          while (notes.length > 1 && now - notes[1]!.at >= disk.safeAfterMs) notes.shift()
          safe = notes[0] && now - notes[0].at >= disk.safeAfterMs ? notes[0].have : []
          notes.push({ at: now, have })
        }
        const sync = disk.lazy ? Promise.resolve(true) : this.handle(t).then((h) => h.datasync()).then(() => true)
        // disque trop lent à la fermeture : on garde la note d'avant
        if (!(await (maxWaitMs > 0 ? Promise.race([sync, sleep(maxWaitMs).then(() => false)]) : sync))) return
        const { id, deviceId, deviceName, name, size, mime, lastModified, chunks, chunkSize, resume, folder, startedAt, lastActivity, historyId } = t
        const file = this.statePath(t)
        await fs.promises.writeFile(`${file}.new`, JSON.stringify({ v: 1, id, deviceId, deviceName, name, size, mime, lastModified, chunks, chunkSize, resume, folder, startedAt, lastActivity, historyId, have, safe, savedAt: Date.now() }), { mode: 0o600 })
        await fs.promises.rename(`${file}.new`, file)
      } catch {
        // disque plein ou retiré : l'écriture du prochain morceau le dira
      } finally {
        t.savedAt = Date.now()
      }
    }
    const p = run().finally(() => {
      if (t.saving === p) t.saving = undefined
    })
    t.saving = p
    void p.then(() => (this.closing ? undefined : this.makeRoom()))
    return p
  }

  /** Fichier temporaire, rouvert au besoin (reprise après un redémarrage). */
  private handle(t: Transfer): Promise<fs.promises.FileHandle> {
    let h = this.handles.get(t.id)
    if (!h) {
      h = fs.promises.open(t.tmpPath, 'r+')
      this.handles.set(t.id, h)
      h.catch(() => this.handles.delete(t.id))
    }
    return h
  }

  /** Referme le fichier une fois les écritures en cours terminées : un fil qui
   *  écrirait encore toucherait sinon un autre fichier ouvert entre-temps. */
  private async closeFile(t: Transfer): Promise<void> {
    clearTimeout(t.saveTimer)
    t.saveTimer = undefined
    await Promise.allSettled([...t.busy.values()])
    await t.saving
    const h = this.handles.get(t.id)
    this.handles.delete(t.id)
    if (h) await h.then((x) => x.close()).catch(() => {})
  }

  // ---------- place sur le disque ----------

  /** Efface les transferts en pause les plus anciens s'ils sont trop nombreux,
   *  ou si la place libre (moins `need`) passe sous 5 Go ou 5 % du disque.
   *  Rend la place libre ensuite, ou null si on ne la connaît pas. */
  private async makeRoom(need = 0): Promise<number | null> {
    const now = Date.now()
    const idle = [...this.active.values()]
      .filter((t) => t.status === 'active' && !t.finishing && t.busy.size === 0 && now - t.lastActivity > PAUSED_AFTER_MS)
      .sort((a, b) => a.lastActivity - b.lastActivity)
    if (idle.length === 0 && need === 0) return null
    const space = await this.diskSpace(this.getCfg().downloadDir)
    const floor = space ? Math.min(5e9, space.total * 0.05) : 0
    let free = space ? space.free : Infinity
    let count = idle.length
    let bytes = idle.reduce((n, t) => n + t.bytes, 0)
    for (const t of idle) {
      if (free - need >= floor && count <= MAX_KEPT && bytes <= MAX_KEPT_BYTES) break
      // reparti pendant qu'on effaçait les autres
      if (t.busy.size > 0 || t.finishing || Date.now() - t.lastActivity <= PAUSED_AFTER_MS) continue
      count--
      bytes -= t.bytes
      free += t.bytes
      await this.abort(t, 'transfert expiré (place sur le disque)', 'expired', 408)
    }
    return space ? free : null
  }

  // ---------- début et reprise ----------

  private resumeKey(deviceId: string, meta: TransferMeta): string | null {
    return typeof meta?.resume === 'string' && RESUME_RE.test(meta.resume) ? `${deviceId}|${meta.resume}|${Number(meta.size)}|${Number(meta.chunkSize)}` : null
  }

  private findResume(deviceId: string, meta: TransferMeta): Transfer | Promise<Transfer> | undefined {
    const key = this.resumeKey(deviceId, meta)
    if (!key) return undefined
    for (const t of this.active.values())
      if (t.status === 'active' && t.resume === meta.resume && t.deviceId === deviceId && t.size === Number(meta.size) && t.chunkSize === Number(meta.chunkSize)) return t
    return this.opening.get(key)
  }

  private findUnacked(deviceId: string, meta: TransferMeta): [string, DoneTransfer] | undefined {
    if (!this.resumeKey(deviceId, meta)) return undefined
    return [...this.done].find(([, d]) => d.unacked && d.resume === meta.resume && d.deviceId === deviceId && d.size === Number(meta.size))
  }

  /** Ce début reprend-il un transfert déjà commencé (donc déjà compté) ? */
  resumes(deviceId: string, meta: unknown): boolean {
    const m = meta as TransferMeta
    return !!this.findResume(deviceId, m) || !!this.findUnacked(deviceId, m)
  }

  async init(device: Device, meta: TransferMeta): Promise<TransferStart> {
    if (!this.loaded) await this.ready
    const cfg = this.getCfg()
    const size = Number(meta?.size)
    const chunkSize = Number(meta?.chunkSize)
    const chunks = Number(meta?.chunks)
    if (!Number.isInteger(size) || size < 0) throw new ApiError('taille invalide', 400, 'badSize')
    if (size > cfg.maxFileMB * 1024 * 1024) throw new ApiError(`fichier trop volumineux (limite ${cfg.maxFileMB} Mo)`, 413, 'tooBig')
    if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > CHUNK_SIZE) throw new ApiError('chunkSize invalide', 400, 'badChunkSize')
    // un fichier vide : aucun morceau, le début puis « fini »
    if (!Number.isInteger(chunks) || chunks !== Math.ceil(size / chunkSize) || chunks > MAX_CHUNKS) throw new ApiError('découpage incohérent', 400, 'badSplit')

    const found = this.findResume(device.id, meta)
    if (found) {
      const t = await found
      this.wake(t)
      return { id: t.id, have: [...t.have].sort((a, b) => a - b), resumed: true }
    }
    const unacked = this.findUnacked(device.id, meta)
    if (unacked) return { id: unacked[0], have: Array.from({ length: unacked[1].chunks }, (_, i) => i), resumed: true }

    const now = Date.now()
    let concurrent = this.pending.get(device.id) ?? 0
    for (const t of this.active.values())
      if (t.deviceId === device.id && t.status === 'active' && (t.busy.size > 0 || now - t.lastActivity < PAUSED_AFTER_MS)) concurrent++
    if (concurrent >= MAX_ACTIVE_TRANSFERS_PER_DEVICE) throw new ApiError('trop de transferts simultanés', 429, 'tooManyTransfers')

    // place réservée tout de suite (même tour de boucle que les contrôles de
    // l'appelant), rendue quoi qu'il arrive à la fin de ce début
    this.pending.set(device.id, (this.pending.get(device.id) ?? 0) + 1)
    const key = this.resumeKey(device.id, meta)
    const opened = this.open(device, meta, size, chunkSize, chunks)
    if (key) this.opening.set(key, opened)
    try {
      return { id: (await opened).id, have: [], resumed: false }
    } finally {
      if (key) this.opening.delete(key)
      const n = (this.pending.get(device.id) ?? 1) - 1
      if (n > 0) this.pending.set(device.id, n)
      else this.pending.delete(device.id)
    }
  }

  private async open(device: Device, meta: TransferMeta, size: number, chunkSize: number, chunks: number): Promise<Transfer> {
    const cfg = this.getCfg()
    const name = sanitizeFilename(meta?.name)

    if (cfg.requireApproval && this.approvalHook) {
      const ok = await this.approvalHook({ deviceName: device.name, name, size })
      if (!ok) throw new ApiError('transfert refusé sur le PC', 403, 'refused')
    }

    this.beforeBegin?.()
    const tmpDir = path.join(cfg.downloadDir, '.tmp')
    const id = randomToken(9)
    const tmpPath = path.join(tmpDir, `${id}.part`)
    let handle: fs.promises.FileHandle
    try {
      await fs.promises.mkdir(tmpDir, { recursive: true })
      const free = await this.makeRoom(size)
      // dit tout de suite, pas après 4 Go. Sauf sur Mac : la place « libre »
      // n'y compte pas ce que macOS efface de lui-même quand il en manque.
      if (free !== null && free < size && process.platform !== 'darwin') throw Object.assign(new Error('disque plein'), { code: 'ENOSPC' })
      handle = await fs.promises.open(tmpPath, 'w')
    } catch (e) {
      throw new ApiError('erreur d’écriture disque', 500, diskErrorKey(e))
    }

    const entry = this.history.add({
      dir: 'in',
      kind: 'file',
      name,
      size,
      deviceId: device.id,
      deviceName: device.name,
      status: 'progress',
    })

    const t: Transfer = {
      id,
      deviceId: device.id,
      deviceName: device.name,
      name,
      size,
      mime: typeof meta?.mime === 'string' ? meta.mime.slice(0, 100) : undefined,
      lastModified: typeof meta?.lastModified === 'number' && Number.isFinite(meta.lastModified) ? meta.lastModified : undefined,
      chunks,
      chunkSize,
      received: 0,
      bytes: 0,
      have: new Set<number>(),
      busy: new Map(),
      resume: this.resumeKey(device.id, meta) ? meta.resume : undefined,
      folder: meta?.folder === true,
      tmpPath,
      status: 'active',
      startedAt: Date.now(),
      lastActivity: Date.now(),
      historyId: entry.id,
    }
    this.active.set(id, t)
    this.handles.set(id, Promise.resolve(handle))
    this.announce(t)
    // un petit fichier est fini bien avant : rien n'est écrit pour lui
    this.saveSoon(t)
    this.scheduleSweep()
    return t
  }

  private announce(t: Transfer): void {
    this.hub.broadcast('transfer-start', { id: t.id, name: t.name, size: t.size, deviceId: t.deviceId, deviceName: t.deviceName })
  }

  /** Un transfert en pause repart : la fenêtre le remontre en cours. */
  private wake(t: Transfer): void {
    t.lastActivity = Date.now()
    if (!t.parked || t.status !== 'active') return
    t.parked = false
    if (this.history.list(300).some((e) => e.id === t.historyId)) this.history.update(t.historyId, { status: 'progress', error: undefined })
    else t.historyId = this.history.add({ dir: 'in', kind: 'file', name: t.name, size: t.size, deviceId: t.deviceId, deviceName: t.deviceName, status: 'progress' }).id
    this.announce(t)
    this.scheduleSweep()
  }

  /** Sans nouvelles depuis longtemps : plus montré en cours, fichier refermé,
   *  morceaux gardés. */
  private async park(t: Transfer): Promise<void> {
    t.parked = true
    this.reportFailure(t, t.lastErrorStatus ?? 408, t.lastErrorKey ?? 'expired')
    this.activity?.end(`up:${t.id}`)
    this.history.update(t.historyId, { status: 'error', error: 'paused' })
    this.hub.broadcast('transfer-error', { id: t.id, name: t.name, reason: 'transfert en pause', code: 'paused' })
    if (t.saving) await t.saving
    await this.save(t)
    if (t.parked) await this.closeFile(t)
  }

  get(id: string): Transfer | undefined {
    return this.active.get(id)
  }

  /** Transfert terminé il y a peu pour cet appareil. */
  finished(id: string, deviceId: string): DoneTransfer | undefined {
    const d = this.done.get(id)
    return d && d.deviceId === deviceId && Date.now() - d.at < DONE_KEEP_MS ? d : undefined
  }

  /** Transferts commencés et pas encore terminés (tous téléphones), débuts
   *  en cours compris. Ceux en pause depuis longtemps n'y sont plus. */
  activeCount(): number {
    let n = 0
    for (const v of this.pending.values()) n += v
    for (const t of this.active.values()) if (t.status === 'active' && Date.now() - t.lastActivity < TRANSFER_IDLE_TIMEOUT_MS) n++
    return n
  }

  /** Le même appareil, appairé de nouveau : ses envois en pause le suivent. */
  adopt(oldIds: string[], deviceId: string): void {
    for (const t of this.active.values()) {
      if (!oldIds.includes(t.deviceId)) continue
      t.deviceId = deviceId
      this.saveSoon(t)
    }
  }

  /** Appareil retiré : rien de lui ne reste à moitié sur le disque. */
  async dropDevice(deviceId: string): Promise<void> {
    for (const t of [...this.active.values()]) if (t.deviceId === deviceId) await this.abort(t, 'appareil retiré', 'deviceUnknown', 403)
  }

  // ---------- morceaux ----------

  /** Longueur EXACTE attendue pour un chunk donné (le dernier est plus court).
   *  On la vérifie strictement : empêche un chunk qui déborde/chevauche un autre
   *  et toute triche sur la taille annoncée. */
  private expectedLen(t: Transfer, index: number): number {
    return index === t.chunks - 1 ? t.size - (t.chunks - 1) * t.chunkSize : t.chunkSize
  }

  /** Déchiffre un morceau et l'écrit à sa place (hors du fil principal quand
   *  il est gros). Rend l'indice de la clé qui l'a ouvert, ou -1 s'il était
   *  déjà là. `settle` est appelé juste avant que ses octets comptent dans
   *  t.bytes (même tour de boucle) : ses octets en route sont retirés au même
   *  moment, la progression n'est jamais comptée deux fois ni en recul. */
  async receive(t: Transfer, index: number, sealed: Uint8Array, keys: Uint8Array[], aad: string, settle?: () => void): Promise<number> {
    if (!Number.isInteger(index) || index < 0 || index >= t.chunks) throw new ApiError('index invalide', 400, 'badIndex')
    // le même morceau déjà en cours d'écriture (réémission) : on attend son
    // sort. Seul un morceau vraiment écrit est acquitté.
    for (let other = t.busy.get(index); other; other = t.busy.get(index)) await other.catch(() => {})
    if (t.have.has(index)) return -1
    if (this.closing) throw new ApiError('arrêt du serveur', 503, 'internal')
    if (t.status !== 'active') throw new ApiError('transfert terminé', 400, 'transferDone')
    const len = this.expectedLen(t, index)
    if (sealed.length !== len + 40) throw new ApiError('taille de chunk invalide', 400, 'badChunkSize')
    const work = this.handle(t).then((h) => openToFile(h.fd, index * t.chunkSize, sealed, keys, aad))
    t.busy.set(index, work)
    let used: number
    try {
      used = await work
    } catch (e) {
      t.busy.delete(index)
      throw await this.writeFailed(t, e)
    }
    t.busy.delete(index)
    if (used < 0) throw new ApiError('morceau illisible', 403, 'badChunk')
    if (t.status !== 'active') throw new ApiError('transfert terminé', 400, 'transferDone')
    this.wake(t)
    t.have.add(index)
    settle?.()
    t.bytes += len
    t.received = t.have.size
    this.activity?.update(`up:${t.id}`, t.bytes, t.size)
    this.pushProgress(t, t.received === t.chunks)
    this.saveSoon(t)
    return used
  }

  private async writeFailed(t: Transfer, e: unknown): Promise<ApiError> {
    // fil de chiffrement perdu : rien à voir avec le disque, à renvoyer
    if (!/^E[A-Z0-9]+$/.test((e as NodeJS.ErrnoException)?.code ?? '') || /^ERR_/.test((e as NodeJS.ErrnoException).code!)) return new ApiError('morceau à renvoyer', 503, 'internal')
    const key = diskErrorKey(e)
    if (key === 'diskFull') {
      // les transferts en pause laissent la place à celui qui avance
      const before = this.active.size
      await this.makeRoom(t.size - t.bytes)
      if (this.active.size < before) return new ApiError('morceau à renvoyer', 503, key)
    }
    await this.abort(t, 'erreur d’écriture disque', key, 500)
    return new ApiError('erreur d’écriture disque', 500, key)
  }

  /** Octets d'un morceau qui arrivent (positif) ou qui ne comptent plus
   *  (négatif : morceau écrit, refusé ou coupé). Renvoie ce qui a vraiment
   *  été compté : jamais plus que les morceaux qu'un téléphone envoie à la
   *  fois, ni plus que ce qui manque au fichier. */
  noteInflight(t: Transfer, delta: number): number {
    const cur = t.inflight ?? 0
    const cap = Math.min(MAX_INFLIGHT_CHUNKS * t.chunkSize, Math.max(0, t.size - t.bytes))
    const applied = delta > 0 ? Math.max(0, Math.min(delta, cap - cur)) : Math.max(-cur, delta)
    t.inflight = cur + applied
    if (applied > 0 && t.status === 'active') {
      t.lastActivity = Date.now()
      this.pushProgress(t, false)
    }
    return applied
  }

  private pushProgress(t: Transfer, force: boolean) {
    const last = this.lastProgressPush.get(t.id) ?? 0
    if (!force && Date.now() - last <= 400) return
    this.lastProgressPush.set(t.id, Date.now())
    // jamais en recul : un morceau coupé en route retire ses octets, la barre
    // attend simplement que le vrai total la rattrape (sinon le PC effaçait sa
    // vitesse et sa barre reculait)
    const bytes = Math.max(this.lastProgressBytes.get(t.id) ?? 0, Math.min(t.size, t.bytes + (t.inflight ?? 0)))
    this.lastProgressBytes.set(t.id, bytes)
    this.hub.broadcast('transfer-progress', { id: t.id, deviceId: t.deviceId, bytes, size: t.size })
  }

  // ---------- fin ----------

  /** Range le fichier à sa place. Redemandé (réponse perdue), rend le même nom. */
  finish(t: Transfer): Promise<string> {
    if (t.finishing) return t.finishing
    if (t.status !== 'active') return Promise.reject(new ApiError('transfert terminé', 400, 'transferDone'))
    if (t.received !== t.chunks || t.bytes !== t.size) return Promise.reject(new ApiError('transfert incomplet', 400, 'transferIncomplete'))
    const p = this.place(t)
    t.finishing = p
    p.catch(() => (t.finishing = undefined))
    return p
  }

  private async place(t: Transfer): Promise<string> {
    // gros fichier : ses derniers octets rejoignent le disque ici, en tâche de
    // fond. Sinon c'est le prochain réglage enregistré qui les attendrait, et
    // la fenêtre se figerait une demi-seconde.
    const big = t.size > FLUSH_FIRST && !disk.lazy
    if (big) await this.handle(t).then((h) => h.datasync()).catch(() => {})
    await this.closeFile(t)
    const cfg = this.getCfg()
    let dir = cfg.downloadDir
    let finalPath = ''
    try {
      // dernier contrôle : le fichier a exactement la taille annoncée
      if ((await fs.promises.stat(t.tmpPath)).size !== t.size) throw new Error('taille inattendue sur le disque')
      try {
        dir = this.folderFor?.(t) || cfg.downloadDir
        fs.mkdirSync(dir, { recursive: true })
      } catch {
        // dossier du mois impossible à créer : le dossier de réception
        dir = cfg.downloadDir
        fs.mkdirSync(dir, { recursive: true })
      }
      // réservation atomique du nom final, puis on écrase le placeholder par le
      // fichier temp : deux transferts du même nom n'écrasent jamais le fichier
      // de l'autre (chacun obtient « nom », « nom (2) »…).
      const folder = t.folder ? await unzipFolder(t.tmpPath, dir).catch(() => null) : null
      if (folder) {
        finalPath = folder.path
        await markFolderFromOutside(folder.path, folder.files)
        await unlink(t.tmpPath)
      } else {
        const reserved = reserveUniquePath(dir, t.name)
        fs.closeSync(reserved.fd)
        finalPath = reserved.path
        await moveFile(t.tmpPath, finalPath)
        await markFromOutside(finalPath)
      }
    } catch (e) {
      if (finalPath) await unlink(finalPath)
      const key = diskErrorKey(e)
      await this.abort(t, 'erreur d’écriture disque', key, 500)
      throw new ApiError('erreur d’écriture disque', 500, key)
    }
    await unlink(this.statePath(t))
    t.status = 'done'
    this.forget(t)
    this.remember(t, path.basename(finalPath))
    if (!big) this.flushLater(finalPath)
    this.history.update(t.historyId, { status: 'ok', error: undefined, path: finalPath, name: path.basename(finalPath) })
    this.hub.broadcast('transfer-done', {
      id: t.id,
      historyId: t.historyId,
      name: path.basename(finalPath),
      size: t.size,
      path: finalPath,
      deviceName: t.deviceName,
    })
    return finalPath
  }

  /** Pousse le fichier fini jusqu'au disque, sans faire attendre l'expéditeur.
   *  Windows le demande par un accès en écriture, qui gênerait une app qui
   *  ouvre aussitôt le fichier : le système s'en charge en quelques secondes. */
  private flushLater(file: string): void {
    if (process.platform === 'win32') return
    this.flushing = this.flushing.then(async () => {
      const h = await fs.promises.open(file, 'r').catch(() => null)
      await h?.sync().catch(() => {})
      await h?.close().catch(() => {})
    })
  }

  private remember(t: Transfer, name: string): void {
    this.done.set(t.id, { deviceId: t.deviceId, name, size: t.size, chunks: t.chunks, at: Date.now(), resume: t.resume })
    for (const id of this.done.keys()) {
      if (this.done.size <= DONE_MAX) break
      this.done.delete(id)
    }
    if (this.doneTimer || this.closing) return
    this.doneTimer = setTimeout(() => {
      this.doneTimer = null
      void this.saveDone()
    }, 1000)
    this.doneTimer.unref?.()
  }

  private async saveDone(): Promise<void> {
    const file = path.join(this.tmpDir(), DONE_FILE)
    await fs.promises.writeFile(file, JSON.stringify([...this.done]), { mode: 0o600 }).catch(() => {})
  }

  /** La réponse à « fini » n'est pas partie (connexion coupée à cet instant). */
  noteUnacked(id: string): void {
    const d = this.done.get(id)
    if (d) d.unacked = true
  }

  private forget(t: Transfer): void {
    this.active.delete(t.id)
    this.lastProgressPush.delete(t.id)
    this.lastProgressBytes.delete(t.id)
    this.activity?.end(`up:${t.id}`)
  }

  /** Compte l'échec d'un transfert UNE seule fois, quel que soit le chemin
   *  (erreur au finish, puis expiration, par exemple). */
  reportFailure(t: Transfer, status: number, reason: string): void {
    if (t.failCounted) return
    t.failCounted = true
    try {
      this.failureHook?.(t, status, reason)
    } catch {
      // statistiques non critiques
    }
  }

  /** Abandonne pour de bon : les morceaux reçus sont effacés. */
  async abort(t: Transfer, reason: string, key?: string, status = 0): Promise<void> {
    if (t.status !== 'active') return
    t.status = 'error'
    this.forget(t)
    this.reportFailure(t, status || t.lastErrorStatus || 0, key ?? t.lastErrorKey ?? 'aborted')
    await this.closeFile(t)
    await unlink(t.tmpPath)
    await unlink(this.statePath(t))
    this.history.update(t.historyId, { status: 'error', error: key ?? reason })
    this.hub.broadcast('transfer-error', { id: t.id, name: t.name, reason, code: key })
  }

  // ---------- ménage ----------

  /** Une seule minuterie, et seulement tant qu'il reste un transfert. */
  private scheduleSweep(): void {
    if (this.closing || this.active.size === 0) return
    const calm = [...this.active.values()].every((t) => t.parked)
    if (this.sweepTimer) {
      if (calm || !this.sweepCalm) return
      clearTimeout(this.sweepTimer)
    }
    this.sweepCalm = calm
    this.sweepTimer = setTimeout(
      () => {
        this.sweepTimer = null
        void this.sweep().finally(() => this.scheduleSweep())
      },
      calm ? 30 * 60_000 : 60_000
    )
    this.sweepTimer.unref?.()
  }

  private async sweep(): Promise<void> {
    const now = Date.now()
    for (const t of [...this.active.values()]) {
      if (t.busy.size > 0 || t.finishing) continue
      const idle = now - t.lastActivity
      if (this.deviceKnown && !this.deviceKnown(t.deviceId)) await this.abort(t, 'appareil retiré', 'deviceUnknown', 403)
      else if (idle > TRANSFER_KEEP_MS) await this.abort(t, 'transfert expiré (inactivité)', 'expired', 408)
      else if (idle > TRANSFER_IDLE_TIMEOUT_MS && !t.parked) await this.park(t)
    }
    await this.makeRoom()
  }

  /** Fermeture de l'app : ce qui est arrivé reste, pour reprendre au retour. */
  async closeAll(): Promise<void> {
    this.closing = true
    if (this.sweepTimer) clearTimeout(this.sweepTimer)
    if (this.doneTimer) clearTimeout(this.doneTimer)
    await this.ready
    if (this.doneTimer) await this.saveDone()
    await Promise.all(
      [...this.active.values()].map(async (t) => {
        clearTimeout(t.saveTimer)
        t.saveTimer = undefined
        if (t.finishing) return void (await t.finishing.catch(() => {}))
        await Promise.allSettled([...t.busy.values()])
        await t.saving
        // en pause et déjà noté : rien de neuf à écrire
        if (!t.parked) {
          await this.save(t, 5000)
          this.history.update(t.historyId, { status: 'error', error: 'interrupted' })
          this.hub.broadcast('transfer-error', { id: t.id, name: t.name, reason: 'arrêt du serveur', code: 'interrupted' })
        }
        await Promise.race([this.closeFile(t), sleep(1000)])
      })
    )
  }
}
