import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { randomToken } from './crypto.js'
import { OUTBOX_MAX_ITEMS } from './constants.js'

export interface OutboxItem {
  id: string
  kind: 'text' | 'file'
  // pour un texte : tapé dans l'interface ('text') ou venu du presse-papiers
  // du PC ('clipboard'). Sert uniquement aux statistiques (type d'envoi).
  origin?: 'text' | 'clipboard'
  text?: string
  name?: string
  size?: number
  mime?: string
  filePath?: string
  /** empreinte courte du fichier (taille et date) : un téléchargement repris
   *  plus tard ne mélange pas deux versions */
  tag?: string
  createdAt: string
  downloads: Record<string, string>
  // téléphones qui voient cet élément. Absent : tous (un seul téléphone ou
  // aucun appairé au moment de l'envoi). Dès qu'un deuxième téléphone est
  // appairé, les éléments sans destinataire sont réservés aux téléphones
  // déjà là (restrictUntargeted) : le nouveau venu ne voit pas le passé.
  to?: string[]
}

/** Empreinte courte d'un fichier : change dès qu'il est modifié. */
export const fileTag = (st: { size: number; mtimeMs: number }): string => createHash('sha256').update(`${st.size}|${st.mtimeMs}`).digest('base64url').slice(0, 16)

const LIST = 'attente.json'
// comme un fichier reçu à moitié
const KEEP_MS = 3 * 24 * 3600_000

/** File d'attente PC -> téléphone. Les fichiers sont copiés dans un dossier
 *  interne pour rester disponibles même si l'original bouge. */
export class Outbox {
  readonly dir: string
  private items: OutboxItem[] = []
  /** Augmente à chaque changement de la liste vue par les téléphones : le
   *  téléphone qui a déjà cette version reçoit « rien de neuf » en quelques
   *  octets au lieu de toute la liste. */
  version = 0

  constructor(home: string) {
    this.dir = path.join(home, 'outbox')
    fs.mkdirSync(this.dir, { recursive: true })
    this.load()
    // le reste vient d'une session précédente et n'attend plus personne
    const kept = new Set([LIST, ...this.items.map((i) => path.basename(i.filePath!))])
    try {
      for (const f of fs.readdirSync(this.dir)) if (!kept.has(f)) fs.rmSync(path.join(this.dir, f), { force: true, recursive: true })
    } catch {
      // rien à purger
    }
  }

  /** Les fichiers que les téléphones n'ont pas encore pris survivent à un
   *  redémarrage de l'app ou de l'ordinateur. Jamais les textes : rien de ce
   *  qui est copié n'est écrit ici. */
  private load(): void {
    let list: unknown
    try {
      list = JSON.parse(fs.readFileSync(path.join(this.dir, LIST), 'utf8'))
    } catch {
      return // première fois, ou liste abîmée
    }
    for (const i of Array.isArray(list) ? (list as OutboxItem[]) : []) {
      if (!i || i.kind !== 'file' || typeof i.id !== 'string' || typeof i.name !== 'string' || typeof i.filePath !== 'string') continue
      if (!(Date.now() - Date.parse(i.createdAt) < KEEP_MS)) continue
      if (i.to !== undefined && !(Array.isArray(i.to) && i.to.every((t) => typeof t === 'string'))) continue
      try {
        if (!fs.statSync(i.filePath).isFile()) continue
      } catch {
        continue // original effacé ou disque débranché
      }
      this.items.push({ ...i, downloads: i.downloads && typeof i.downloads === 'object' ? i.downloads : {} })
    }
  }

  private save(): void {
    const taken = (i: OutboxItem) => (i.to ? i.to.every((t) => i.downloads[t]) : Object.keys(i.downloads).length > 0)
    const file = path.join(this.dir, LIST)
    try {
      fs.writeFileSync(file + '.tmp', JSON.stringify(this.items.filter((i) => i.kind === 'file' && !taken(i))), { mode: 0o600 })
      fs.renameSync(file + '.tmp', file)
    } catch {
      // disque plein : la file marche, elle ne survivra pas au redémarrage
    }
  }

  private changed(): void {
    this.version++
    this.save()
  }

  addText(text: string, origin: 'text' | 'clipboard' = 'text', to?: string[]): OutboxItem {
    const item: OutboxItem = {
      id: randomToken(8),
      kind: 'text',
      origin,
      text,
      size: Buffer.byteLength(text, 'utf8'),
      createdAt: new Date().toISOString(),
      downloads: {},
    }
    if (to) item.to = [...to]
    this.items.unshift(item)
    this.prune()
    this.version++
    return item
  }

  fileTarget(id: string, safeName: string): string {
    return path.join(this.dir, `${id}_${safeName}`)
  }

  addFile(safeName: string, filePath: string, size: number, mime?: string, to?: string[]): OutboxItem {
    const item: OutboxItem = {
      id: randomToken(8),
      kind: 'file',
      name: safeName,
      filePath,
      size,
      mime,
      createdAt: new Date().toISOString(),
      downloads: {},
    }
    try {
      item.tag = fileTag(fs.statSync(filePath))
    } catch {
      // illisible : le téléchargement le dira
    }
    if (to) item.to = [...to]
    this.items.unshift(item)
    this.prune()
    this.changed()
    return item
  }

  /** Cet élément est-il destiné à ce téléphone ? */
  visibleTo(item: OutboxItem, deviceId: string): boolean {
    return !item.to || item.to.includes(deviceId)
  }

  /** Un deuxième téléphone vient d'être appairé : ce qui était en attente
   *  pour « tous » reste réservé aux téléphones déjà appairés. */
  restrictUntargeted(deviceIds: string[]): void {
    let changed = false
    for (const item of this.items) {
      if (item.to) continue
      item.to = [...deviceIds]
      changed = true
    }
    if (changed) this.changed()
  }

  /** Le même téléphone rescanné (nouvel appairage) : ce qui attendait son
   *  ancien appairage lui revient aussi. */
  shareTargets(fromIds: string[], deviceId: string): void {
    let changed = false
    for (const item of this.items) {
      if (!item.to || item.to.includes(deviceId) || !item.to.some((id) => fromIds.includes(id))) continue
      item.to.push(deviceId)
      changed = true
    }
    if (changed) this.changed()
  }

  get(id: string): OutboxItem | undefined {
    return this.items.find((i) => i.id === id)
  }

  /** Le fichier tel qu'il est maintenant. S'il a changé, la liste vue par les
   *  téléphones est à relire. Rend son empreinte. */
  refresh(item: OutboxItem, st: { size: number; mtimeMs: number }): string {
    const tag = fileTag(st)
    if (item.tag !== tag) {
      item.tag = tag
      item.size = st.size
      this.version++
    }
    return tag
  }

  markDownloaded(id: string, deviceId: string): void {
    const item = this.get(id)
    if (!item) return
    item.downloads[deviceId] = new Date().toISOString()
    if (item.kind === 'file') this.save()
  }

  remove(id: string): boolean {
    const idx = this.items.findIndex((i) => i.id === id)
    if (idx === -1) return false
    const [item] = this.items.splice(idx, 1)
    if (item?.filePath && item.filePath.startsWith(this.dir)) fs.unlink(item.filePath, () => {})
    this.changed()
    return true
  }

  /** Vide toute la file et ses fichiers (« Réinitialiser ce PC »). */
  clearAll(): void {
    for (const item of this.items) {
      if (item.filePath && item.filePath.startsWith(this.dir)) fs.unlink(item.filePath, () => {})
    }
    this.items = []
    this.changed()
  }

  /** Éléments bruts (usage interne au serveur, jamais renvoyés tels quels). */
  listRaw(): readonly OutboxItem[] {
    return this.items
  }

  /** Liste vue par UN téléphone : seulement ce qui lui est destiné. */
  listForPhone(deviceId: string) {
    return this.items.filter((i) => this.visibleTo(i, deviceId)).map((i) => ({
      id: i.id,
      kind: i.kind,
      name: i.name,
      size: i.size,
      mime: i.mime,
      tag: i.tag,
      text: i.kind === 'text' ? i.text : undefined,
      // « clipboard » : parti tout seul après une copie, pas envoyé exprès
      origin: i.origin,
      createdAt: i.createdAt,
    }))
  }

  listAdmin() {
    return this.items.map((i) => ({
      id: i.id,
      kind: i.kind,
      name: i.name,
      size: i.size,
      mime: i.mime,
      preview: i.kind === 'text' ? (i.text ?? '').slice(0, 120) : undefined,
      createdAt: i.createdAt,
      downloads: i.downloads,
      to: i.to,
    }))
  }

  private prune(): void {
    while (this.items.length > OUTBOX_MAX_ITEMS) {
      const item = this.items.pop()
      if (item?.filePath && item.filePath.startsWith(this.dir)) fs.unlink(item.filePath, () => {})
    }
  }
}
