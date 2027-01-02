import fs from 'node:fs'
import path from 'node:path'
import { randomToken } from './crypto.js'
import { readJsonSafe } from './safefile.js'
import type { Config } from './config.js'
import { secretKind, type SecretKind } from './secrets.js'

export interface ClipImage {
  /** fichier PNG complet sur le disque (~/.flitdrop/clipimg/<id>.png) */
  path: string
  /** miniature en data URL : remplie seulement par list() pour le téléphone,
   *  et dans les historiques d'avant la 0.9 (sortie vers un fichier au
   *  premier lancement) */
  thumb?: string
  w: number
  h: number
  /** taille du PNG, en octets */
  bytes?: number
  /** empreinte de l'image telle qu'elle était dans le presse-papiers (usage
   *  interne, jamais envoyée) : la même image encore copiée au redémarrage
   *  n'est pas ajoutée une deuxième fois. Absente des entrées d'avant 0.6.6. */
  fp?: string
}

export interface ClipEntry {
  id: string
  ts: string
  /** texte pour une entrée texte, ou légende ("Image 1200×800") pour une image.
   *  Texte long : son début seulement, la suite est dans cliptxt/<id>.txt. */
  text: string
  /** longueur du texte entier, quand `text` n'en est que le début */
  long?: number
  kind: 'text' | 'image'
  /** 'pc' pour une copie locale, sinon le nom de l'appareil qui a envoyé. */
  source: string
  image?: ClipImage
}
/** `secret` : clé, mot de passe, code… à ne pas afficher en clair. Calculé à la
 *  lecture (jamais écrit) : vaut aussi pour ce qui était déjà gardé. */
export type ClipPublic = Omit<ClipEntry, 'image'> & { image?: { thumb: string; w: number; h: number }; secret?: SecretKind }

/** Temps laissé pour revenir sur « Tout effacer » (le message en montre un peu moins). */
export const UNDO_MS = 15_000

/** Le plus d'éléments que l'on peut garder. */
export const CLIP_MAX_ITEMS = 3000
// un élément d'historique reste un extrait de presse-papiers, pas un fichier
const MAX_TEXT_CHARS = 1_000_000
// au-delà, le texte a son propre fichier : la liste reste légère à réécrire à
// chaque copie, même pleine
const INLINE_CHARS = 4_000
// place des images sur le disque : les plus anciennes partent d'abord
const MAX_IMAGE_BYTES = 2 * 1024 ** 3
const THUMB_URL = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/

/** Historique local du presse-papiers, façon Paste : stocké sur le PC
 *  uniquement (~/.flitdrop/cliphistory.json, clipimg/ et cliptxt/), jamais
 *  envoyé à un serveur, purgé automatiquement selon la rétention choisie. */
export class ClipHistory {
  private entries: ClipEntry[] = []
  private file: string
  readonly imgDir: string
  private readonly txtDir: string
  private timer: ReturnType<typeof setTimeout> | null = null
  private writing = false
  private dirty = false
  // ce qui vient d'être effacé, encore récupérable quelques secondes : hors de la
  // liste (et du disque, pour la liste), les fichiers partent à la fin du délai
  private trash: ClipEntry[] = []
  private trashTimer: ReturnType<typeof setTimeout> | null = null
  private secrets = new WeakMap<ClipEntry, SecretKind | 'no'>()
  /** Augmente à chaque changement de la liste (ajout, remontée, retrait,
   *  purge) : le téléphone qui a déjà cette version reçoit « rien de neuf ». */
  version = 0

  constructor(home: string) {
    this.file = path.join(home, 'cliphistory.json')
    this.imgDir = path.join(home, 'clipimg')
    this.txtDir = path.join(home, 'cliptxt')
    for (const d of [this.imgDir, this.txtDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 })
    const list = readJsonSafe(this.file)
    if (Array.isArray(list)) {
      this.entries = (list as ClipEntry[])
        .filter((e) => e && typeof e.text === 'string' && typeof e.id === 'string')
        .map((e) => ({ ...e, kind: e.kind === 'image' ? ('image' as const) : ('text' as const) }))
      this.slim()
      this.sweep()
    }
  }

  /** Fichiers sans élément dans la liste : Flitdrop a été coupé pendant le délai
   *  d'annulation. Ce qui a été effacé l'est pour de bon. */
  private sweep(): void {
    const known = new Set(this.entries.map((e) => e.id))
    for (const dir of [this.imgDir, this.txtDir]) {
      let names: string[] = []
      try {
        names = fs.readdirSync(dir)
      } catch {
        continue
      }
      for (const n of names) {
        const id = /^([\w-]+)\.(?:png|mini|txt)$/.exec(n)?.[1]
        if (id && !known.has(id)) fs.unlink(path.join(dir, n), () => {})
      }
    }
  }

  /** Clé, mot de passe, code ? Retenu par élément (le texte ne change jamais). */
  private secretOf(e: ClipEntry): SecretKind | undefined {
    if (e.kind !== 'text') return undefined
    let k = this.secrets.get(e)
    if (!k) this.secrets.set(e, (k = (e.long ? null : secretKind(e.text)) ?? 'no'))
    return k === 'no' ? undefined : k
  }

  /** Historique d'une version d'avant : miniatures et textes longs sortent de
   *  la liste. Un échec d'écriture laisse l'entrée telle quelle. */
  private slim(): void {
    let changed = false
    for (const e of this.entries) {
      try {
        if (e.image?.thumb) {
          if (this.writeThumb(e.id, e.image.thumb)) delete e.image.thumb
          changed = true
        }
        if (e.kind === 'text' && !e.long && e.text.length > INLINE_CHARS) {
          this.shorten(e)
          changed = true
        }
      } catch {
        // disque plein ou protégé : gardé dans la liste
      }
    }
    if (changed) this.save()
  }

  private textFile = (id: string) => path.join(this.txtDir, `${id}.txt`)
  private thumbFile = (id: string) => path.join(this.imgDir, `${id}.mini`)

  private writeThumb(id: string, dataUrl: string): boolean {
    const m = THUMB_URL.exec(dataUrl)
    if (!m) return false
    fs.writeFileSync(this.thumbFile(id), Buffer.from(m[2]!, 'base64'), { mode: 0o600 })
    return true
  }

  /** Texte long : rangé dans son fichier, le début reste dans la liste. */
  private shorten(e: ClipEntry): void {
    fs.writeFileSync(this.textFile(e.id), e.text, { mode: 0o600 })
    e.long = e.text.length
    e.text = e.text.slice(0, INLINE_CHARS)
  }

  private fullText(e: ClipEntry): string {
    if (!e.long) return e.text
    try {
      return fs.readFileSync(this.textFile(e.id), 'utf8')
    } catch {
      return e.text
    }
  }

  /** Ajoute une entrée texte (dédoublonne contre la plus récente) et purge. */
  add(text: string, source: string, cfg: Config): ClipEntry | null {
    const t = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
    if (!t.trim()) return null
    const top = this.entries[0]
    if (top?.kind === 'text' && (top.long ?? top.text.length) === t.length && t.startsWith(top.text) && this.fullText(top) === t) return null
    const entry: ClipEntry = { id: randomToken(6), ts: new Date().toISOString(), text: t, kind: 'text', source: source.slice(0, 40) }
    if (t.length > INLINE_CHARS) {
      try {
        this.shorten(entry)
      } catch {
        // disque plein : le début au moins
        entry.text = t.slice(0, INLINE_CHARS)
      }
    }
    this.entries.unshift(entry)
    this.purge(cfg)
    this.persist()
    return { ...entry, text: t }
  }

  /** Ajoute une image copiée sur le PC. `png` est écrit sur le disque, `thumb`
   *  (data URL) sert d'aperçu. Refusée si c'est la même image que l'entrée la
   *  plus récente (image restée copiée d'un lancement à l'autre). */
  addImage(png: Buffer, thumb: string, w: number, h: number, source: string, cfg: Config, fp?: string): ClipEntry | null {
    if (!png || png.length === 0) return null
    if (this.sameAsTop(png, w, h, fp)) return null
    const id = randomToken(6)
    const file = path.join(this.imgDir, `${id}.png`)
    const image: ClipImage = { path: file, w, h, bytes: png.length, ...(fp ? { fp } : {}) }
    try {
      fs.writeFileSync(file, png, { mode: 0o600 })
      if (!this.writeThumb(id, thumb)) image.thumb = thumb
    } catch {
      return null
    }
    const entry: ClipEntry = { id, ts: new Date().toISOString(), text: `Image ${w}×${h}`, kind: 'image', source: source.slice(0, 40), image }
    this.entries.unshift(entry)
    this.purge(cfg)
    this.persist()
    return entry
  }

  /** Même image que l'entrée la plus récente ? Par l'empreinte quand elle est
   *  connue, sinon (entrée d'une version précédente) en comparant le PNG
   *  enregistré : il est alors complété de l'empreinte pour la fois suivante. */
  private sameAsTop(png: Buffer, w: number, h: number, fp?: string): boolean {
    const top = this.entries[0]
    if (!top || top.kind !== 'image' || !top.image) return false
    if (fp && top.image.fp) return top.image.fp === fp
    if (top.image.w !== w || top.image.h !== h) return false
    try {
      if (fs.statSync(top.image.path).size !== png.length) return false
      if (!fs.readFileSync(top.image.path).equals(png)) return false
    } catch {
      return false
    }
    if (fp) {
      top.image.fp = fp
      this.save()
    }
    return true
  }

  /** L'image qu'on vient de recopier depuis l'historique (entrée remontée en
   *  tête) est désormais dans le presse-papiers sous cette empreinte : on la
   *  retient, pour ne pas la rajouter au prochain lancement. */
  adoptFingerprint(fp: string): void {
    const top = this.entries[0]
    if (!fp || !top || top.kind !== 'image' || !top.image || top.image.fp === fp) return
    top.image.fp = fp
    this.save()
  }

  /** Remonte une entrée existante en tête (re-copie depuis l'historique). */
  bump(id: string): ClipEntry | null {
    const idx = this.entries.findIndex((e) => e.id === id)
    if (idx === -1) return null
    const [entry] = this.entries.splice(idx, 1)
    if (!entry) return null
    entry.ts = new Date().toISOString()
    this.entries.unshift(entry)
    this.persist()
    return entry
  }

  /** L'entrée, texte entier compris. */
  get(id: string): ClipEntry | undefined {
    const e = this.entries.find((x) => x.id === id)
    return e?.long ? { ...e, text: this.fullText(e) } : e
  }

  remove(id: string): boolean {
    const entry = this.entries.find((e) => e.id === id)
    if (!entry) return false
    this.discard([entry])
    return true
  }

  /** Efface tout. Récupérable quelques secondes (`restore`), sauf `now`. */
  clear(now = false): number {
    const n = this.entries.length
    this.discard(this.entries)
    if (now) this.emptyTrash()
    return n
  }

  /** Retire les clés et mots de passe déjà gardés (option « ne pas garder »). */
  removeSecrets(): number {
    const gone = this.entries.filter((e) => this.secretOf(e))
    if (gone.length > 0) this.discard(gone)
    return gone.length
  }

  private discard(gone: ClipEntry[]): void {
    this.emptyTrash()
    const ids = new Set(gone)
    this.trash = gone
    this.entries = this.entries.filter((e) => !ids.has(e))
    if (gone.length > 0) {
      this.trashTimer = setTimeout(() => this.emptyTrash(), UNDO_MS)
      this.trashTimer.unref?.()
    }
    this.persist()
  }

  /** Annule le dernier effacement. Renvoie le nombre d'éléments revenus. */
  restore(): number {
    const back = this.trash
    if (this.trashTimer) clearTimeout(this.trashTimer)
    this.trashTimer = null
    this.trash = []
    if (back.length === 0) return 0
    this.entries = [...this.entries, ...back].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
    this.persist()
    return back.length
  }

  private emptyTrash(): void {
    if (this.trashTimer) clearTimeout(this.trashTimer)
    this.trashTimer = null
    for (const e of this.trash) this.deleteFiles(e)
    this.trash = []
  }

  purge(cfg: Config): void {
    const cutoff = Date.now() - cfg.clipHistoryMaxDays * 24 * 60 * 60 * 1000
    const kept: ClipEntry[] = []
    const dropped: ClipEntry[] = []
    let images = 0
    for (const e of this.entries) {
      images += e.image?.bytes ?? 0
      if (Date.parse(e.ts) >= cutoff && kept.length < cfg.clipHistoryMaxItems && (!e.image || images <= MAX_IMAGE_BYTES)) kept.push(e)
      else dropped.push(e)
    }
    if (dropped.length === 0) return
    this.entries = kept
    for (const e of dropped) this.deleteFiles(e)
    this.persist()
  }

  private deleteFiles(e: ClipEntry): void {
    if (e.long) fs.unlink(this.textFile(e.id), () => {})
    if (e.kind !== 'image') return
    fs.unlink(this.thumbFile(e.id), () => {})
    if (e.image?.path && e.image.path.startsWith(this.imgDir)) fs.unlink(e.image.path, () => {})
  }

  /** Miniature d'une image, ou null. */
  thumb(id: string): { type: string; data: Buffer } | null {
    const e = this.entries.find((x) => x.id === id)
    if (e?.kind !== 'image') return null
    const old = THUMB_URL.exec(e.image?.thumb ?? '')
    if (old) return { type: old[1]!, data: Buffer.from(old[2]!, 'base64') }
    try {
      const data = fs.readFileSync(this.thumbFile(id))
      return { type: data[0] === 0x89 ? 'image/png' : 'image/jpeg', data }
    } catch {
      return null
    }
  }

  /** Vue publique : sans le chemin disque ni l'empreinte (usage interne
   *  seulement). `thumbUrl` : adresse de la miniature (fenêtre du PC) ; sans
   *  elle, la miniature est dans la réponse (téléphone). */
  list(n = 300, thumbUrl?: (id: string) => string): ClipPublic[] {
    return this.entries.slice(0, n).map((e) => this.pub(e, thumbUrl))
  }

  private pub(entry: ClipEntry, thumbUrl?: (id: string) => string): ClipPublic {
    const { image, ...e } = entry
    const secret = this.secretOf(entry)
    if (e.kind !== 'image' || !image) return secret ? { ...e, secret } : e
    let thumb = thumbUrl?.(e.id)
    if (thumb === undefined) {
      const t = this.thumb(e.id)
      thumb = t ? `data:${t.type};base64,${t.data.toString('base64')}` : ''
    }
    return { ...e, image: { thumb, w: image.w, h: image.h } }
  }

  /** Les `n` textes les plus récents (version gratuite de Flitdrop Pro : la
   *  vue est limitée, rien n'est effacé). */
  listTexts(n: number): ClipPublic[] {
    const out: ClipPublic[] = []
    for (const e of this.entries) {
      if (out.length >= n) break
      if (e.kind === 'text') out.push(this.pub(e))
    }
    return out
  }

  size(): number {
    return this.entries.length
  }

  /** Pour la jauge des réglages : place prise sur le disque et nombre de
   *  copies par jour, mesuré sur les jours déjà gardés. */
  usage(): { items: number; bytes: number; perDay: number } {
    let bytes = 0
    for (const e of this.entries) bytes += e.image?.bytes ?? e.long ?? e.text.length
    const oldest = this.entries[this.entries.length - 1]
    const days = oldest ? Math.max(1, (Date.now() - Date.parse(oldest.ts)) / 86_400_000) : 1
    return { items: this.entries.length, bytes, perDay: Math.ceil(this.entries.length / days) }
  }

  private persist(): void {
    this.version++
    this.save()
  }

  /** Écriture différée sur le disque, sans changer la version de la liste
   *  (une empreinte ajoutée ne change rien à ce que voit le téléphone). À
   *  côté puis remplacée d'un coup : un PC éteint au mauvais moment garde la
   *  liste d'avant, jamais un fichier à moitié écrit. */
  private save(): void {
    this.dirty = true
    if (this.timer || this.writing) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.writing = true
      this.dirty = false
      const tmp = `${this.file}.new`
      // 0600 : l'historique du presse-papiers peut contenir des données sensibles
      fs.promises
        .writeFile(tmp, JSON.stringify(this.entries), { mode: 0o600 })
        .then(() => fs.promises.rename(tmp, this.file))
        .catch(() => {})
        .finally(() => {
          this.writing = false
          if (this.dirty) this.save()
        })
    }, 400)
    this.timer.unref?.()
  }

  /** Fermeture : ce qui attendait est écrit tout de suite. */
  async flush(): Promise<void> {
    this.emptyTrash()
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    while (this.writing) await new Promise((r) => setTimeout(r, 10))
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.dirty) return
    this.dirty = false
    try {
      fs.writeFileSync(`${this.file}.new`, JSON.stringify(this.entries), { mode: 0o600 })
      fs.renameSync(`${this.file}.new`, this.file)
    } catch {
      // disque plein : la liste d'avant reste
    }
  }
}
