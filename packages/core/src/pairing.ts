import fs from 'node:fs'
import path from 'node:path'
import type { PeerLink } from './peer.js'
import { readJsonSafe, writeFileSafe } from './safefile.js'
import { newKey, randomToken } from './crypto.js'

const TWIN_SILENT_MS = 10 * 60 * 1000
const DAY_MS = 86_400_000
/** Silence après lequel un appareil remplacé par un autre du même nom n'est
 *  plus montré. */
const STALE_SILENT_MS = 14 * DAY_MS
// ancien appairage du même téléphone, mis de côté : gardé 30 jours au cas où
// ce serait en fait un autre téléphone (il revient alors tout seul)
const RETIRED_KEEP_MS = 30 * 24 * 60 * 60 * 1000

/** Empreinte du modèle donnée par la page du téléphone (taille d'écran,
 *  densité, version du système) : lettres, chiffres et « .x@|_- » seulement. */
export function cleanHw(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/[^\w.@|-]/g, '').slice(0, 64) : ''
}

/** Nom d'appareil donné par le téléphone (ou tapé sur le PC) : sans
 *  caractères de contrôle, invisibles ni de sens d'écriture, espaces
 *  resserrés, 40 caractères au plus. « PC » est réservé à ce PC. */
export function cleanDeviceName(raw: string): string {
  const clean = [...String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim()]
  const name = clean.slice(0, 40).join('').trim()
  return /^pc$/i.test(name) ? '' : name
}
import { b64u, timingSafeEqualStr } from './util.js'

export interface Device {
  id: string
  // un autre ordinateur Flitdrop (voir peer.ts) : de quoi lui envoyer
  link?: PeerLink
  name: string
  keyB64: string
  shortcutToken: string
  platform?: string
  // « retired » : ancien appairage du même téléphone, remplacé par un plus
  // récent (voir retireTwins). Invisible et refusé, sauf son hello, qui le
  // remet en service (c'était en fait un autre téléphone).
  status: 'pending' | 'active' | 'retired'
  retiredAt?: string
  retiredFor?: string
  // nom donné par le téléphone lui-même (« iPhone », modèle Android), même
  // après un renommage sur le PC, et empreinte du modèle (cleanHw)
  label?: string
  hw?: string
  // deux téléphones identiques sur ce PC (un appairage mis de côté est
  // revenu) : plus jamais de mise de côté automatique pour celui-ci
  noAutoMerge?: boolean
  createdAt: string
  lastSeenAt?: string
  // identité du PC qui a créé cet appairage. Un appareil dont l'instanceId ne
  // correspond pas à ce PC est refusé (appairage lié à une autre machine).
  instanceId?: string
  // clé de session en ATTENTE de confirmation (rotation « make-before-break ») :
  // générée au 1er hello, renvoyée au téléphone, mais l'ancienne clé reste
  // valide jusqu'à ce qu'une requête arrive chiffrée sous la nouvelle (preuve
  // que le téléphone l'a bien reçue). Évite tout blocage si la réponse hello
  // se perd sur un wifi capricieux.
  pendingKeyB64?: string
  // ce téléphone voit le presse-papiers du PC (historique et envoi
  // automatique). Le premier téléphone appairé l'a d'office ; un téléphone
  // ajouté ensuite part sans, jusqu'à ce qu'on l'active sur le PC. Absent :
  // appairage d'avant ce réglage (complété au chargement) ou pas encore actif.
  clipShare?: boolean
  // d'où ce téléphone s'est déjà connecté : icône de l'écran d'accueil,
  // navigateur. Une icône a sa propre mémoire sur iPhone (voir iconTwin).
  // « app » : l'application Flitdrop du téléphone, qui n'a pas de page à perdre.
  from?: { icon?: true; browser?: true; app?: true }
  // code affiché pour rouvrir la page d'un téléphone déjà relié (« Ouvrir sur
  // iPhone ») : sa fiche, à lui rendre au lieu d'en créer une deuxième
  reopenOf?: string
}

/** Version gratuite : un appareil de chaque sorte (un iPhone, un Android, un
 *  PC Windows, un Mac...). Le dernier relié de chaque sorte sert, les autres
 *  sont en pause : rien n'est effacé, tout revient avec Pro ou quand on retire
 *  l'autre. Le même modèle relié deux fois (page web et app du même téléphone,
 *  données du navigateur effacées) ne compte qu'une fois. Calculé à chaque
 *  lecture, jamais enregistré. */
export function pausedDevices(list: readonly Pick<Device, 'id' | 'platform' | 'status' | 'createdAt' | 'hw'>[]): Set<string> {
  const kept = new Map<string, { hw?: string }>()
  const paused = new Set<string>()
  const active = list.filter((d) => d.status === 'active' && d.platform)
  // plus récent d'abord ; à la même milliseconde, le dernier ajouté
  for (const d of active.reverse().sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const first = kept.get(d.platform!)
    if (!first) kept.set(d.platform!, { hw: d.hw })
    else if (!d.hw || d.hw !== first.hw) paused.add(d.id)
  }
  return paused
}

export class DeviceStore {
  private file: string
  private devices = new Map<string, Device>()

  constructor(home: string) {
    this.file = path.join(home, 'devices.json')
    const list = readJsonSafe(this.file)
    if (Array.isArray(list)) for (const d of list as Device[]) if (d && d.id && d.keyB64) this.devices.set(d.id, d)
    this.migrateClipShare()
  }

  /** Appairages d'avant le partage par téléphone : tous les téléphones déjà
   *  appairés voyaient le presse-papiers du PC, ils le gardent. Seuls les
   *  téléphones appairés après la mise à jour partent sans (le premier
   *  excepté). Choisir « le plus ancien » donnait souvent le presse-papiers à
   *  une trace morte du même téléphone (rescanné) et le retirait à celui qu'on
   *  utilise vraiment. */
  private migrateClipShare(): void {
    const active = [...this.devices.values()].filter((d) => d.status === 'active')
    if (!active.some((d) => typeof d.clipShare !== 'boolean')) return
    for (const d of active) if (typeof d.clipShare !== 'boolean') d.clipShare = true
    try {
      this.save()
    } catch {
      // dossier en lecture seule : la règle est réappliquée au prochain lancement
    }
  }

  /** `forget` : un appareil vient d'être retiré exprès, la copie de secours
   *  (qui contient encore sa clé) part avec lui. */
  private save(forget = false): void {
    // 0600 : le fichier contient les clés des appareils ; on le garde lisible
    // par le seul propriétaire (sans effet sur Windows, utile sur macOS/Linux).
    writeFileSafe(this.file, JSON.stringify([...this.devices.values()], null, 2))
    if (forget) fs.rmSync(`${this.file}.bak`, { force: true })
  }

  create(instanceId?: string, reopenOf?: string): Device {
    const d: Device = {
      id: randomToken(9),
      name: 'Nouvel appareil',
      keyB64: b64u.enc(newKey()),
      shortcutToken: randomToken(18),
      status: 'pending',
      createdAt: new Date().toISOString(),
      instanceId,
      ...(reopenOf ? { reopenOf } : {}),
    }
    this.devices.set(d.id, d)
    this.save()
    return d
  }

  get(id: string): Device | undefined {
    return this.devices.get(id)
  }

  key(id: string): Uint8Array | undefined {
    const d = this.devices.get(id)
    return d ? b64u.dec(d.keyB64) : undefined
  }

  byShortcutToken(token: string): Device | undefined {
    for (const d of this.devices.values()) {
      if (d.status === 'active' && timingSafeEqualStr(d.shortcutToken, token)) return d
    }
    return undefined
  }

  /** Démarre une rotation de clé (au tout premier hello) : génère une clé de
   *  session en attente SANS écraser la clé du QR. Idempotent : un hello répété
   *  (réponse perdue) renvoie la MÊME clé en attente, pas une nouvelle. */
  beginRotation(id: string): void {
    const d = this.devices.get(id)
    if (!d || d.pendingKeyB64) return
    d.pendingKeyB64 = b64u.enc(newKey())
    this.save()
  }

  /** Clé de session en attente (base64url) à renvoyer au téléphone, ou undefined. */
  pendingKey(id: string): string | undefined {
    return this.devices.get(id)?.pendingKeyB64
  }

  /** Clés à essayer pour déchiffrer une requête : la clé courante, puis la clé
   *  en attente (fenêtre de rotation). `pending:true` signale qu'ouvrir avec
   *  celle-ci doit déclencher la promotion. */
  candidateKeys(id: string): { key: Uint8Array; pending: boolean }[] {
    const d = this.devices.get(id)
    if (!d) return []
    const out = [{ key: b64u.dec(d.keyB64), pending: false }]
    if (d.pendingKeyB64) out.push({ key: b64u.dec(d.pendingKeyB64), pending: true })
    return out
  }

  /** Promotion : le téléphone a prouvé qu'il détient la clé de session ; elle
   *  devient la clé unique et l'ancienne (celle du QR) est abandonnée. */
  promoteKey(id: string): void {
    const d = this.devices.get(id)
    if (!d || !d.pendingKeyB64) return
    d.keyB64 = d.pendingKeyB64
    delete d.pendingKeyB64
    this.save()
  }

  /** Retourne true si l'appareil vient d'être appairé (était en attente). */
  activate(id: string, info: { name?: string; platform?: string; hw?: unknown }): boolean {
    const d = this.devices.get(id)
    if (!d || d.status === 'retired') return false
    const wasPending = d.status === 'pending'
    if (wasPending && info.name) d.name = cleanDeviceName(info.name) || d.name
    if (info.name) d.label = cleanDeviceName(info.name) || d.label
    const hw = cleanHw(info.hw)
    if (hw) d.hw = hw
    if (info.platform) d.platform = info.platform.slice(0, 24)
    // premier téléphone de ce PC : il voit le presse-papiers du PC, comme
    // avant. Un téléphone de plus (celui d'un proche, par exemple) part sans.
    // Le même téléphone rescanné (données du navigateur effacées, « Oublier
    // ce PC ») reprend ce qu'avait son ancien appairage, sinon le seul
    // téléphone de la maison perdrait le presse-papiers.
    if (wasPending || typeof d.clipShare !== 'boolean') {
      const twins = wasPending ? this.twinsOf(id) : []
      d.clipShare =
        twins.length > 0
          ? twins.some((o) => o.clipShare === true)
          : ![...this.devices.values()].some((o) => o.id !== id && o.status === 'active')
    }
    d.status = 'active'
    d.lastSeenAt = new Date().toISOString()
    this.save()
    return wasPending
  }

  /** Anciens appairages qui ressemblent au même téléphone : actifs, même
   *  système et même nom que celui-ci (le nom donné par le téléphone, jamais
   *  renommé sur le PC depuis). */
  private twinsOf(id: string): Device[] {
    const d = this.devices.get(id)
    if (!d || !d.platform) return []
    // Un iPhone se nomme toujours « iPhone » : le téléphone d'un proche aurait
    // hérité du presse-papiers et des fichiers en attente du premier. On ne
    // reconnaît le même téléphone que si l'ancien appairage s'est tu depuis
    // au moins 10 minutes (données du navigateur effacées, plus de contact).
    const now = Date.now()
    return [...this.devices.values()].filter((o) => {
      if (o.id === id || o.status !== 'active' || o.platform !== d.platform || o.name !== d.name) return false
      const seen = o.lastSeenAt ? Date.parse(o.lastSeenAt) : 0
      return !(now - seen < TWIN_SILENT_MS)
    })
  }

  /** Identifiants des anciens appairages du même téléphone (voir twinsOf). */
  twinIds(id: string): string[] {
    return this.twinsOf(id).map((o) => o.id)
  }

  /** Le téléphone a prouvé (clé de son ancien appairage) qu'il remplace
   *  `oldId` : l'ancien est oublié, le nouveau garde son nom (renommé sur le
   *  PC, peut-être), son partage du presse-papiers et l'adresse de son
   *  Raccourci iPhone. Rend true si `oldId` existait. */
  replace(oldId: string, newId: string): boolean {
    const o = this.devices.get(oldId)
    const d = this.devices.get(newId)
    if (!o || !d || oldId === newId || o.status === 'pending') return false
    this.inherit(d, o)
    this.devices.delete(oldId)
    this.save()
    return true
  }

  /** Cet appairage est-il un ancien passage du même appareil que `d` ? Même
   *  système et même nom donné par l'appareil, puis, du plus sûr au moins sûr :
   *  même modèle exactement et 10 minutes de silence ; même écran (une mise à
   *  jour d'iOS change le reste de l'empreinte) ou empreinte inconnue, et un
   *  jour de silence ; rien d'autre en commun, mais deux semaines de silence
   *  (téléphone changé, pas un deuxième). Il revient toujours s'il dit bonjour. */
  private isOldTrace(o: Device, d: Device, now: number): boolean {
    if (o.id === d.id || o.status !== 'active' || !d.platform || o.platform !== d.platform || !!o.link !== !!d.link) return false
    if ((o.label ?? o.name) !== (d.label ?? d.name) || !(Date.parse(o.createdAt) < Date.parse(d.createdAt))) return false
    const at = (x: Device) => Date.parse(x.lastSeenAt ?? x.createdAt) || 0
    const silent = now - at(o)
    if (at(d) <= at(o)) return false
    if (silent >= STALE_SILENT_MS) return true
    // deux appareils identiques déjà reconnus : seul un long silence compte
    if (o.noAutoMerge || d.noAutoMerge) return false
    if (o.link) return silent >= 3 * DAY_MS
    if (o.hw && o.hw === d.hw) return silent >= TWIN_SILENT_MS
    const screen = (hw: string | undefined) => hw?.split('|')[0]
    return silent >= DAY_MS && (!o.hw || !d.hw || screen(o.hw) === screen(d.hw))
  }

  /** La page s'est ouverte depuis l'icône ou depuis le navigateur ; sans
   *  `icon`, c'est l'application, qui ne le dit pas. */
  noteFrom(id: string, icon?: boolean): void {
    const d = this.devices.get(id)
    const k = icon === undefined ? 'app' : icon ? 'icon' : 'browser'
    if (!d || d.from?.[k]) return
    d.from = { ...d.from, [k]: true }
    this.save()
  }

  /** Cette icône, reliée à part, est-elle celle d'un téléphone déjà relié dans
   *  le navigateur ? Même système, même modèle, même nom donné par l'appareil
   *  et même adresse sur le wifi (`sameIp`) ; celle-ci n'a jamais servi que
   *  par l'icône, l'autre a servi dans le navigateur. Au moindre doute (deux candidats, clé pas
   *  encore confirmée) : undefined, rien ne change. */
  iconTwin(id: string, sameIp: (otherId: string) => boolean): Device | undefined {
    const d = this.devices.get(id)
    if (!d || d.status !== 'active' || d.link || !d.hw || !d.platform || !d.from?.icon || d.from.browser) return undefined
    const found = [...this.devices.values()].filter(
      (o) =>
        o.id !== id &&
        o.status === 'active' &&
        !o.link &&
        o.platform === d.platform &&
        o.hw === d.hw &&
        (o.label ?? o.name) === (d.label ?? d.name) &&
        !!o.from?.browser &&
        sameIp(o.id)
    )
    return found.length === 1 && !found[0]!.pendingKeyB64 ? found[0] : undefined
  }

  /** Code « Ouvrir sur iPhone » scanné : la fiche à rendre à ce téléphone.
   *  Scanné par un autre (autre système, autre écran) : undefined, c'est un
   *  appareil de plus, comme avec un code normal. */
  reopened(id: string): Device | undefined {
    const d = this.devices.get(id)
    const o = d?.reopenOf ? this.devices.get(d.reopenOf) : undefined
    if (!d || !o || o.id === id || o.link || o.status === 'pending' || o.platform !== d.platform) return undefined
    const screen = (hw: string | undefined) => hw?.split('|')[0]
    return o.hw && d.hw && screen(o.hw) !== screen(d.hw) ? undefined : o
  }

  /** L'icône a repris la fiche `keepId` de son téléphone : la sienne part, et
   *  celle qui reste garde son nom et l'adresse de son Raccourci. */
  absorb(goneId: string, keepId: string): boolean {
    const o = this.devices.get(goneId)
    const d = this.devices.get(keepId)
    if (!o || !d || goneId === keepId) return false
    if (o.name !== (o.label ?? o.name) && d.name === (d.label ?? d.name)) d.name = o.name
    if (o.clipShare === true) d.clipShare = true
    this.devices.delete(goneId)
    this.save()
    return true
  }

  /** Anciens appairages du même appareil, plus anciens que celui-ci : mis de
   *  côté (pas effacés), ils n'encombrent plus la liste. Rend leurs
   *  identifiants. */
  retireTwins(id: string, now = Date.now()): string[] {
    const d = this.devices.get(id)
    if (!d || d.status !== 'active') return []
    const out: string[] = []
    for (const o of this.devices.values()) {
      if (!this.isOldTrace(o, d, now)) continue
      this.inherit(d, o)
      o.status = 'retired'
      o.retiredAt = new Date(now).toISOString()
      o.retiredFor = id
      out.push(o.id)
    }
    if (out.length > 0) this.save()
    return out
  }

  /** Ménage sans attendre un bonjour (lancement, puis de temps en temps) :
   *  chaque appareil ne reste affiché qu'une fois. Du plus récent au plus
   *  ancien ; rend les remplacements faits. */
  sweepTwins(now = Date.now()): { kept: string; gone: string[] }[] {
    const list = [...this.devices.values()].filter((d) => d.status === 'active').sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    const out: { kept: string; gone: string[] }[] = []
    for (const d of list) {
      const gone = this.retireTwins(d.id, now)
      if (gone.length > 0) out.push({ kept: d.id, gone })
    }
    return out
  }

  /** Un appairage mis de côté dit bonjour : c'était un autre téléphone,
   *  identique. Il revient tel quel, et ni lui ni celui qui l'avait remplacé
   *  ne seront plus jamais mis de côté automatiquement. */
  unretire(id: string): boolean {
    const o = this.devices.get(id)
    if (!o || o.status !== 'retired') return false
    const d = o.retiredFor ? this.devices.get(o.retiredFor) : undefined
    if (d) {
      d.noAutoMerge = true
      // le Raccourci iPhone de l'appairage revenu reste le sien
      if (d.shortcutToken === o.shortcutToken) d.shortcutToken = randomToken(18)
    }
    o.status = 'active'
    o.lastSeenAt = new Date().toISOString()
    o.noAutoMerge = true
    delete o.retiredAt
    delete o.retiredFor
    this.save()
    return true
  }

  /** Ce que le nouvel appairage reprend de l'ancien (même téléphone). */
  private inherit(d: Device, o: Device): void {
    // renommé sur le PC (« iPhone de Léa ») : le nom reste
    if (o.name !== (o.label ?? o.name) && d.name === (d.label ?? d.name)) d.name = o.name
    if (o.clipShare === true) d.clipShare = true
    // le Raccourci iPhone déjà réglé continue de marcher
    d.shortcutToken = o.shortcutToken
  }

  /** Cet appareil est un ordinateur Flitdrop. Le même ordinateur relié une
   *  deuxième fois remplace sa fiche d'avant (nom et réglage gardés). Rend les
   *  identifiants des fiches remplacées. */
  linkComputer(id: string, link: PeerLink, info: { name?: string; platform?: string }): string[] {
    const d = this.devices.get(id)
    if (!d) return []
    const gone: string[] = []
    for (const o of [...this.devices.values()]) {
      if (o.id === id || o.link?.instanceId !== link.instanceId) continue
      if (o.name !== (o.label ?? o.name)) d.name = o.name
      if (o.clipShare === true) d.clipShare = true
      this.devices.delete(o.id)
      gone.push(o.id)
    }
    const fresh = d.status === 'pending' || !d.link
    if (d.status === 'pending') {
      d.name = cleanDeviceName(info.name ?? '') || d.name
      d.status = 'active'
      d.lastSeenAt = new Date().toISOString()
    }
    d.label = cleanDeviceName(info.name ?? '') || d.label
    if (info.platform) d.platform = info.platform.slice(0, 24)
    // relié à la main, avec un code, des deux côtés : ce qui est copié ici s'y
    // colle. Se coupe d'un clic sur l'appareil (l'ordinateur d'un collègue).
    if (fresh && gone.length === 0) d.clipShare = true
    d.link = link
    this.save(gone.length > 0)
    return gone
  }

  /** Clé de session ou adresses de l'ordinateur relié changées. */
  saveLink(id: string, link: PeerLink): void {
    const d = this.devices.get(id)
    if (!d?.link) return
    d.link = { ...link, hosts: [...link.hosts] }
    this.save()
  }

  computers(): Device[] {
    return [...this.devices.values()].filter((d) => d.status === 'active' && d.link)
  }

  /** Vu à l'instant, sans écrire sur le disque (ordinateurs : chaque minute). */
  seen(id: string): void {
    const d = this.devices.get(id)
    if (d) d.lastSeenAt = new Date().toISOString()
  }

  touch(id: string): void {
    const d = this.devices.get(id)
    if (!d) return
    const last = d.lastSeenAt ? Date.parse(d.lastSeenAt) : 0
    d.lastSeenAt = new Date().toISOString()
    if (Date.now() - last > 60_000) this.save()
  }

  rename(id: string, name: string): boolean {
    const d = this.devices.get(id)
    if (!d) return false
    d.name = cleanDeviceName(name) || d.name
    this.save()
    return true
  }

  /** Le presse-papiers du PC est-il partagé avec ce téléphone ? */
  clipShared(id: string): boolean {
    const d = this.devices.get(id)
    return !!d && d.status === 'active' && d.clipShare === true
  }

  setClipShare(id: string, on: boolean): boolean {
    const d = this.devices.get(id)
    if (!d || d.status !== 'active') return false
    if (d.clipShare !== on) {
      d.clipShare = on
      this.save()
    }
    return true
  }

  revoke(id: string): boolean {
    const ok = this.devices.delete(id)
    if (ok) this.save(true)
    return ok
  }

  /** Oublie les QR d'appairage non scannés à temps. Rend leurs identifiants :
   *  le serveur s'en souvient un moment pour dire « code expiré » au
   *  téléphone qui scanne trop tard, au lieu de « téléphone retiré ». */
  prunePending(maxAgeMs: number): string[] {
    const removed: string[] = []
    const now = Date.now()
    for (const d of [...this.devices.values()]) {
      if (d.status === 'pending' && now - Date.parse(d.createdAt) > maxAgeMs) {
        this.devices.delete(d.id)
        removed.push(d.id)
      }
    }
    if (removed.length > 0) this.save()
    return removed
  }

  /** Oublie les appareils inactifs depuis très longtemps (hygiène : évite qu'un
   *  PC accumule d'anciens appairages, par ex. sur une machine partagée). */
  pruneIdle(maxIdleMs: number): number {
    let removed = 0
    const now = Date.now()
    for (const d of [...this.devices.values()]) {
      const last = d.lastSeenAt ? Date.parse(d.lastSeenAt) : Date.parse(d.createdAt)
      const retired = d.status === 'retired' && now - Date.parse(d.retiredAt ?? d.createdAt) > RETIRED_KEEP_MS
      if (retired || (d.status === 'active' && now - last > maxIdleMs)) {
        this.devices.delete(d.id)
        removed++
      }
    }
    if (removed > 0) this.save()
    return removed
  }

  /** Oublie TOUS les appareils (« Réinitialiser ce PC »). */
  clear(): number {
    const n = this.devices.size
    this.devices.clear()
    this.save(true)
    return n
  }

  paused(): Set<string> {
    return pausedDevices([...this.devices.values()])
  }

  listPublic() {
    return [...this.devices.values()].filter((d) => d.status !== 'retired').map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      status: d.status,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      shortcutToken: d.shortcutToken,
      clipShare: d.clipShare === true,
      computer: !!d.link,
      // que l'application : jamais de page à rouvrir
      app: !!d.hw?.startsWith('app-') || (!!d.from?.app && !d.from.browser && !d.from.icon),
    }))
  }
}
