import { burst, endFlow, play, puff, setSounds, startFlow, type Flow } from './stage.js'
import { t as tr, tp, rtf, fmtBytes, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { pairCodeState, fmtCountdown, firewallCheckDue, addVisibleMs, firewallStepKeys } from './onboarding.js'
import { FIREWALL_CHECK_AFTER_MS } from '../constants.js'
import { SpeedMeter, progressText } from './speed.js'

// langue courante : détectée d'abord, puis alignée sur le réglage serveur.
let lang: Lang = langFrom(navigator.language)
const t = (key: string, params?: Record<string, string | number>) => tr(lang, key, params)
const fmtSize = (bytes: number) => fmtBytes(lang, bytes)

interface DevicePub {
  id: string
  name: string
  platform?: string
  status: 'pending' | 'active'
  createdAt: string
  lastSeenAt?: string
  shortcutToken: string
  /** ce téléphone voit le presse-papiers du PC (absent d'un coeur plus ancien) */
  clipShare?: boolean
  /** un autre ordinateur Flitdrop */
  computer?: boolean
}
interface HistEntry {
  id: string
  ts: string
  dir: 'in' | 'out'
  kind: 'file' | 'text' | 'clip'
  name?: string
  size?: number
  preview?: string
  deviceName?: string
  status: 'ok' | 'error' | 'progress'
  path?: string
  error?: string
}
interface OutboxEntry {
  id: string
  kind: 'text' | 'file'
  name?: string
  size?: number
  preview?: string
  createdAt: string
  downloads: Record<string, string>
  /** téléphones destinataires ; absent : tous */
  to?: string[]
}
interface ClipEntry {
  id: string
  ts: string
  text: string
  kind: 'text' | 'image'
  source: string
  image?: { thumb: string; w: number; h: number }
}
interface State {
  product: string
  version: string
  config: {
    deviceName: string
    downloadDir: string
    maxFileMB: number
    requireApproval: boolean
    clipboardAutoPush: boolean
    clipHistoryEnabled: boolean
    clipHistoryMaxItems: number
    clipHistoryMaxDays: number
    theme: 'system' | 'light' | 'dark'
    skin: 'auto' | 'apple' | 'windows'
    lang: 'auto' | 'fr' | 'en' | 'de'
    shortcutsEnabled: boolean
    autoUpdate: boolean
    /** clic droit de l'Explorateur et du Finder ; absent hors app de bureau */
    shellMenu?: boolean
    sounds: boolean
    basicStats: boolean
    telemetryConsent: boolean
    telemetryAsked: boolean
    basicNoticeShown: boolean
    /** la question du lancement à l'ouverture de session a reçu une réponse */
    autostartAsked?: boolean
    /** un premier transfert a réussi (fin du premier envoi guidé) */
    firstTransferDone?: boolean
    /** Flitdrop Pro : photos et vidéos rangées par mois (absent d'un coeur plus ancien) */
    sortPhotosByMonth?: boolean
    port: number
  }
  /** Flitdrop Pro (absent d'un coeur plus ancien : comme « off ») */
  pro?: ProStateUI
  /** entrées du presse-papiers gardées mais pas montrées (version gratuite) */
  clipHidden?: number
  /** destinataire proposé quand plusieurs téléphones sont appairés ('all' ou un identifiant) */
  sendTo?: string
  /** lancement à l'ouverture de session ; null ou absent : hors app de bureau */
  autostart?: boolean | null
  /** carte de demande de note à montrer */
  rate?: boolean
  hostname: string
  /** pare-feu de Windows ; null ou absent : pas de vérification possible
   *  (Mac, Linux, ligne de commande, coeur plus ancien) */
  firewall?: {
    checking: boolean
    repairing: boolean
    problem: 'public' | 'rule' | null
    network: string | null
    /** « Réparer » n'y peut rien (absent d'un coeur plus ancien) */
    blocker?: 'blockAll' | 'managed' | null
    /** Flitdrop n'est pas dans « Applications autorisées » */
    noRule?: boolean
    /** la règle de « Réparer » couvrira aussi les réseaux publics */
    publicToo?: boolean
    repair: 'ok' | 'cancelled' | 'failed' | null
    fixed: boolean
  } | null
  /** signalé par l'app de bureau (absent d'un coeur plus ancien) */
  host?: { macUpdate: { version: string; reveal?: number } | null; loginItemNeedsApproval: boolean }
  ips: string[]
  devices: DevicePub[]
  history: HistEntry[]
  outbox: OutboxEntry[]
  clipHistory: ClipEntry[]
}

/** État Flitdrop Pro envoyé par le PC (license.ts, ProState). */
interface ProStateUI {
  plan: 'off' | 'trial' | 'free' | 'pro'
  trialDaysLeft?: number
  trialEndsAt?: string
  limit?: number
  used?: number
  left?: number
  resetAt?: string
  price?: string
  earlyPrice?: string
  earlyUntil?: string
  card?: 'limit' | 'trial' | 'welcome' | 'waiting' | 'success' | 'used' | 'devices' | null
  waiting?: { since: string; polling: boolean } | null
  restoreEmail?: string | null
  /** installation d'avant Flitdrop Pro : presse-papiers complet gratuit */
  legacy?: boolean
}

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

let state: State | null = null
let currentPairingId: string | null = null
let currentPairUrl = ''
let currentDeviceId: string | null = null
// fenêtre d'appairage : codes montrés depuis l'ouverture (renouvelés
// compris), heure d'expiration du code affiché (horloge de cette page),
// téléphone appairé, guide montré
let pairIds = new Set<string>()
let pairExpiresAt = 0
let pairPaired = false
let pairGuide = false
let pairRenewedAt = 0
let pairRenewing = false
let pairTimer: ReturnType<typeof setTimeout> | undefined
// pare-feu : temps de QR visible depuis l'ouverture, dernier battement du
// compte à rebours, vérification déjà demandée pour cette ouverture
let pairVisibleMs = 0
let pairLastTick = 0
let pairFwAsked = false

// destinataire choisi dans « Envoyer » (plusieurs téléphones) : 'all' ou un
// identifiant. null : celui que propose le PC (le dernier utilisé).
let sendChoice: string | null = null
const progressCards = new Map<string, { li: HTMLLIElement; bar: HTMLSpanElement; sub: HTMLElement; meter: SpeedMeter }>()
// fichiers du PC en train de partir vers un téléphone : vitesse et temps
// restant sous leur ligne dans « Envoyer »
const outboxProgress = new Map<string, { meter: SpeedMeter; bytes: number; size: number; deviceName: string; at: number }>()
// fin de secours de chaque ligne de progression (voir 'outbox-progress')
const outboxProgressEnd = new Map<string, ReturnType<typeof setTimeout>>()
const outboxSubs = new Map<string, HTMLElement>()

// ---------- utilitaires ----------

async function api<T = Record<string, unknown>>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch('/api/admin' + path, init)
  if (!r.ok) {
    // le serveur renvoie un CODE d'erreur stable, traduit ici (jamais de texte figé)
    const j = (await r.json().catch(() => ({}))) as { code?: string }
    throw new Error(j.code ? t('err.' + j.code) : t('err.generic', { status: r.status }))
  }
  return r.json() as Promise<T>
}

const postJSON = (path: string, body: unknown) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

/** Événement d'interface (accueil, historique…) confié au serveur LOCAL, qui
 *  décide selon le choix de la personne (détaillé uniquement). Jamais d'envoi
 *  direct vers internet depuis cette page. */
function uiEvent(event: string) {
  void postJSON('/telemetry/event', { event }).catch(() => {})
}

function toast(title: string, sub?: string) {
  const t = document.createElement('div')
  t.className = 'toastitem'
  const b = document.createElement('b')
  b.textContent = title
  t.appendChild(b)
  if (sub) {
    const s = document.createElement('small')
    s.textContent = sub
    t.appendChild(s)
  }
  $('toasts').appendChild(t)
  setTimeout(() => t.remove(), 4200)
}

const rel = (ts?: string): string => rtf(lang, ts)

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast(t('common.copied'))
  } catch {
    toast(t('common.copyFailed'))
  }
}

// ---------- rendu ----------

const VIEW_KEYS: Record<string, string> = {
  home: 'nav.home',
  activity: 'nav.history',
  clip: 'nav.clipboard',
  settings: 'nav.settings',
}
let currentView = 'home'
const HERO: Record<string, string> = { activity: 'clock', clip: 'clipboard', settings: 'gear' }
function viewTitle() {
  const home = currentView === 'home' && state !== null && state.devices.some((d) => d.status === 'active')
  $('viewTitle').textContent = home ? t('home.title') : t(VIEW_KEYS[currentView] ?? 'nav.home')
}

/** Change de section tout de suite. Le clic dans la barre latérale passe par
 *  `glideTo`, qui habille ce changement. */
function switchView(view: string) {
  currentView = view
  document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === view))
  for (const v of Object.keys(VIEW_KEYS)) $(`view-${v}`).classList.toggle('hidden', v !== view)
  if (view === 'activity') uiEvent('history_opened')
  document.body.dataset.view = view
  movePill(Object.keys(VIEW_KEYS).indexOf(view))
  viewTitle()
  const art = HERO[view]
  const hero = $('hero') as unknown as HTMLImageElement
  if (art) hero.src = `/assets/art/${art}.webp`
  hero.classList.toggle('hidden', !art)
  $('viewSub').classList.toggle('hidden', view !== 'settings')
  $('btnPair').classList.toggle('hidden', view !== 'home')
  document.querySelector('.main')?.scrollTo({ top: 0 })
}

/** La pastille de la barre latérale s'étire vers sa cible, puis se resserre :
 *  le bord de tête part avant le bord de queue. */
const NAV_STEP = 52
let pillAt = 0
function movePill(to: number) {
  const pill = document.querySelector<HTMLElement>('.nav-glow')
  if (!pill || to < 0 || to === pillAt) return
  const from = pillAt
  pillAt = to
  const y = to * NAV_STEP
  const now = pill.getBoundingClientRect()
  const top = now.height > 0 ? now.top - (pill.parentElement?.getBoundingClientRect().top ?? 0) : from * NAV_STEP
  for (const a of pill.getAnimations()) a.cancel()
  pill.style.transform = `translateY(${y}px)`
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || !now.height) return
  const reach = Math.min(Math.abs(y - top), 30) + 48
  const mid = top + (y - top) * 0.6 + (48 - reach) / 2
  pill.animate(
    [
      { transform: `translateY(${top}px)`, height: `${now.height}px`, easing: 'cubic-bezier(0.4, 0, 0.7, 0.6)' },
      { transform: `translateY(${mid}px)`, height: `${reach}px`, offset: 0.34, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)' },
      { transform: `translateY(${y}px)`, height: '48px' },
    ],
    { duration: 460 },
  )
}

/** Passage d'une section à l'autre : l'ancienne se floute et s'efface, le décor
 *  fond vers sa nouvelle couleur, la nouvelle arrive du côté où l'on va et
 *  devient nette. Le système dessine une image de l'ancienne page : aucune
 *  liste n'est recalculée pendant le mouvement. */
function glideTo(view: string) {
  if (view === currentView) return
  const order = Object.keys(VIEW_KEYS)
  const root = document.documentElement
  root.style.setProperty('--dir', order.indexOf(view) > order.indexOf(currentView) ? '1' : '-1')
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void>; ready: Promise<void> } }
  if (!doc.startViewTransition || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return switchView(view)
  root.classList.add('moved')
  const vt = doc.startViewTransition(() => switchView(view))
  vt.ready.catch(() => {})
  vt.finished.catch(() => {})
}

const svg = (d: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`
const ICON = {
  up: svg('<path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  more: svg('<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" stroke-width="2.6"/>'),
  close: svg('<path d="m7 7 10 10M17 7 7 17"/>'),
  copy: svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V7A2.5 2.5 0 0 0 13 4.500H7A2.500 2.500 0 0 0 4.500 7v6A2.500 2.500 0 0 0 7 15.500h1.500"/>'),
  open: svg('<path d="M9 6H7a2.500 2.500 0 0 0-2.500 2.500V17A2.500 2.500 0 0 0 7 19.500h8.500A2.500 2.500 0 0 0 18 17v-2M13 4.500h6.500V11M19 5l-8 8"/>'),
  link: svg('<path d="M10 14a3.800 3.800 0 0 0 5.400 0l3-3a3.800 3.800 0 0 0-5.400-5.400l-1 1M14 10a3.800 3.800 0 0 0-5.400 0l-3 3a3.800 3.800 0 0 0 5.400 5.400l1-1"/>'),
  text: svg('<path d="M5 7h14M5 12h14M5 17h8"/>'),
  warn: svg('<path d="M12 8v5m0 3.200v.01"/><circle cx="12" cy="12" r="8.500"/>'),
}

type Look = 'ios' | 'android' | 'mac' | 'windows' | 'linux' | 'all'
const lookOf = (d: DevicePub): Look => {
  const p = (d.platform ?? '').toLowerCase()
  if (p === 'mac' || p === 'windows' || p === 'linux' || p === 'android') return p
  return d.computer ? 'windows' : 'ios'
}

/** L'appareil en 3D (tools/art/render.py). */
const artImg = (name: string): string => `<img class="art" src="/assets/art/${name}.webp" alt="" draggable="false">`
function deviceArt(look: Look, tablet = false): string {
  if (look === 'all') return `<span class="group">${artImg('windows')}${artImg('ios')}</span>`
  return artImg(tablet ? 'tablet' : look)
}

const isOnline = (d: DevicePub): boolean => !!d.lastSeenAt && Date.now() - Date.parse(d.lastSeenAt) < (d.computer ? 90_000 : 30_000)

// transferts en cours vers ou depuis un appareil : anneau sous l'objet et
// courant de lumière entre lui et cet ordinateur (le bouton d'envoi)
const tileBusy = new Map<string, { pct: number; until: ReturnType<typeof setTimeout> }>()
const tileOf = (id: string) => document.querySelector<HTMLElement>(`.tile[data-id="${CSS.escape(id)}"]`)
const rectOf = (el: Element | null | undefined): DOMRect | undefined => {
  const b = el?.getBoundingClientRect()
  return b && b.width > 0 ? b : undefined
}
const objRect = (id: string) => rectOf(tileOf(id)?.querySelector('.obj'))
const hereRect = () => rectOf($('btnQueueText'))
function showBusy(id: string) {
  const el = tileOf(id)
  const b = tileBusy.get(id)
  if (!el) return
  el.classList.toggle('busy', !!b)
  if (b) el.style.setProperty('--p', String(b.pct))
  const st = el.querySelector('.st')
  const d = state?.devices.find((x) => x.id === id)
  if (st && d) st.textContent = b ? t('home.pct', { pct: Math.round(b.pct) }) : isOnline(d) ? t('radar.online') : rel(d.lastSeenAt)
}
function setBusy(id: string | undefined, bytes: number, size: number, dir: 'in' | 'out') {
  if (!id || !(size > 0)) return
  clearTimeout(tileBusy.get(id)?.until)
  tileBusy.set(id, { pct: Math.min(100, (bytes / size) * 100), until: setTimeout(() => endBusy(id, false), 15_000) })
  startFlow(id, dir === 'out' ? { from: hereRect, to: () => objRect(id) } : { from: () => objRect(id), to: hereRect })
  showBusy(id)
}
function bounce(id: string) {
  const el = tileOf(id)
  if (!el) return
  el.classList.remove('hit')
  void el.offsetWidth
  el.classList.add('hit')
}
/** `arrived` : où la gerbe éclate, chez lui ou ici. */
function endBusy(id: string | undefined, ok: boolean, arrived: 'there' | 'here' = 'there') {
  if (!id) return
  const b = tileBusy.get(id)
  if (b) clearTimeout(b.until)
  tileBusy.delete(id)
  endFlow(id)
  showBusy(id)
  if (!ok) return
  if (arrived === 'there') {
    burst(objRect(id))
    bounce(id)
  } else burst(hereRect())
}
const idByName = (name?: string) => activeDevices().find((d) => d.name === name)?.id

/** Départ : une volée de lumière du geste vers l'appareil choisi. */
function flitTo(from: HTMLElement | { x: number; y: number }) {
  const tile = document.querySelector<HTMLElement>('.tile.on') ?? document.querySelector<HTMLElement>('.tile[data-id]')
  const id = tile?.dataset.id
  if (!id) return
  const flow: Flow = { from: () => (from instanceof HTMLElement ? rectOf(from) : new DOMRect(from.x - 20, from.y - 20, 40, 40)), to: () => objRect(id) }
  void play('send')
  puff(flow, 34)
  setTimeout(() => {
    burst(objRect(id))
    bounce(id)
  }, 620)
}

let tilesKey = ''
function renderDevices() {
  if (!state) return
  const active = activeDevices()
  $('homeEmpty').classList.toggle('hidden', active.length > 0)
  $('homeMain').classList.toggle('hidden', active.length === 0)
  if (active.length === 0) {
    const art = $('firstArt')
    if (!art.firstChild) art.innerHTML = ['windows', 'ios', 'mac'].map(artImg).join('')
    tilesKey = ''
    return
  }
  const to = sendTarget() ?? active[0]!.id
  // rien de neuf : les tuiles restent en place (pas d'animation rejouée)
  const key = JSON.stringify([lang, active.map((d) => [d.id, d.name, d.platform])])
  const box = $('tiles')
  if (key !== tilesKey) {
    tilesKey = key
    box.innerHTML = ''
    const add = (id: string, look: Look, name: string, art: string, i: number, more: boolean) => {
      const el = document.createElement('div')
      el.className = `tile ${look}`
      el.dataset.id = id
      el.style.setProperty('--i', String(i))
      const pick = document.createElement('button')
      pick.type = 'button'
      pick.className = 'pick'
      pick.setAttribute('role', 'radio')
      // anneau : ellipse dessinée depuis le haut, longueur ramenée à 100
      pick.innerHTML = `<span class="obj"><svg class="ring" viewBox="0 0 200 64" aria-hidden="true"><ellipse cx="100" cy="32" rx="94" ry="27"/><path class="bar" fill="none" stroke-width="5" pathLength="100" d="M100 5a94 27 0 1 1 0 54a94 27 0 1 1 0-54"/></svg>${art}</span>`
      const b = document.createElement('b')
      b.textContent = name
      const st = document.createElement('span')
      st.className = 'st'
      pick.append(b, st)
      pick.onclick = () => {
        if (sendChoice !== id) void play('tick')
        sendChoice = id
        renderDevices()
      }
      el.append(pick)
      if (more) {
        const m = document.createElement('button')
        m.type = 'button'
        m.className = 'more'
        m.title = t('home.more')
        m.setAttribute('aria-label', `${t('home.more')} : ${name}`)
        m.innerHTML = ICON.more
        m.onclick = () => openDeviceModal(id)
        el.append(m)
      }
      box.append(el)
    }
    active.forEach((d, i) => add(d.id, lookOf(d), d.name, deviceArt(lookOf(d), d.platform === 'ipad'), i, true))
    if (active.length > 1) add('all', 'all', t('home.allShort'), deviceArt('all'), active.length, false)
    box.style.setProperty('--n', String(box.children.length))
  }
  for (const el of box.querySelectorAll<HTMLElement>('.tile[data-id]')) {
    const id = el.dataset.id!
    const d = active.find((x) => x.id === id)
    el.classList.toggle('on', id === to)
    el.querySelector('.pick')?.setAttribute('aria-checked', String(id === to))
    el.classList.toggle('online', !!d && isOnline(d))
    if (d) showBusy(id)
  }
}

/** Famille d'un fichier d'après son extension : vignette et filtres. */
function fileKind(name: string): { cls: string; ext: string } {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? ''
  const is = (l: string) => l.split(' ').includes(ext)
  const cls = is('jpg jpeg png gif webp heic heif avif bmp tif tiff dng svg')
    ? 'photo'
    : is('mp4 mov m4v avi mkv webm 3gp')
      ? 'video'
      : is('mp3 m4a aac wav flac ogg opus')
        ? 'audio'
        : is('pdf')
          ? 'pdf'
          : is('doc docx odt rtf txt md pages ppt pptx odp key')
            ? 'doc'
            : is('xls xlsx csv ods numbers')
              ? 'sheet'
              : is('zip rar 7z tar gz tgz bz2 xz')
                ? 'zip'
                : is('exe msi dmg pkg app apk ipa bat cmd ps1 sh deb appimage iso')
                  ? 'app'
                  : 'file'
  return { cls, ext }
}
/** Objet 3D du type de contenu. */
function typeBadge(cls: string): HTMLElement {
  const el = document.createElement('img')
  el.className = 'ft'
  el.src = `/assets/art/f-${cls}.webp`
  el.alt = ''
  return el
}
const fileBadge = (name: string): HTMLElement => typeBadge(fileKind(name).cls)
const isLink = (s: string): boolean => /^https?:\/\/\S+$/i.test(s.trim())
const domainOf = (s: string): string => {
  try {
    return new URL(s.trim()).hostname.replace(/^www\./, '')
  } catch {
    return s
  }
}

/** Fichier reçu : un clic sur la ligne l'ouvre (photos, vidéos, sons,
 *  documents) ; un programme ou un script est seulement montré dans son
 *  dossier. Le petit bouton dossier le montre toujours, sélectionné. */
const OPEN_DIRECTLY = /\.(jpe?g|png|gif|webp|hei[cf]|avif|bmp|tiff?|dng|mp4|mov|m4v|avi|mkv|webm|3gp|mp3|m4a|aac|wav|flac|ogg|opus|pdf|txt|md|csv|rtf|docx|xlsx|pptx|odt|ods|odp)$/i
// photos et vidéos : une miniature à la place de l'icône
const THUMBNAIL = /\.(jpe?g|png|gif|webp|hei[cf]|avif|bmp|tiff?|dng|mp4|mov|m4v|avi|mkv|webm|3gp)$/i

function openReceived(historyId: string | undefined, name: string, reveal: boolean) {
  const done = historyId
    ? postJSON('/open-received', { id: historyId, reveal: reveal || !OPEN_DIRECTLY.test(name) })
    : postJSON('/open-folder', {})
  void done.catch(() => toast(t('toast.fileGone')))
}

/** Bouton dossier (icône) : montre le fichier dans son dossier. */
function revealButton(historyId: string | undefined, name: string): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'hbtn icon'
  const label = historyId ? t('file.reveal') : t('feed.openFolder')
  b.title = label
  b.setAttribute('aria-label', label)
  b.innerHTML =
    '<svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3.6l1.8 2h6.6a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5H4a1.5 1.5 0 0 1-1.5-1.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>'
  b.onclick = (ev) => {
    ev.stopPropagation()
    openReceived(historyId, name, true)
  }
  return b
}

/** Miniature d'une photo ou d'une vidéo reçue (sinon l'icône donnée). */
function receivedThumb(historyId: string | undefined, name: string, fallback: HTMLElement): HTMLElement {
  if (!historyId || !THUMBNAIL.test(name)) return fallback
  const img = document.createElement('img')
  img.className = 'hthumb'
  img.alt = ''
  img.loading = 'lazy'
  img.decoding = 'async'
  img.src = `/api/admin/thumb/${encodeURIComponent(historyId)}`
  img.onerror = () => img.replaceWith(fallback)
  return img
}

/** Zone cliquable d'un fichier reçu (miniature et nom) : l'ouvre. */
function receivedOpener(historyId: string | undefined, name: string, ...content: HTMLElement[]): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'hopen'
  b.title = historyId && OPEN_DIRECTLY.test(name) ? t('file.open') : historyId ? t('file.reveal') : t('feed.openFolder')
  b.append(...content)
  b.onclick = () => openReceived(historyId, name, false)
  return b
}

let histFilter: 'all' | 'media' | 'files' | 'texts' = 'all'
const histGroup = (e: HistEntry): 'media' | 'files' | 'texts' => (e.kind !== 'file' ? 'texts' : /^(photo|video)$/.test(fileKind(e.name ?? '').cls) ? 'media' : 'files')

function dayLabel(ts: string): string {
  const d = new Date(ts)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000)
  if (days <= 0) return t('hist.today')
  if (days === 1) return t('hist.yesterday')
  return d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' })
}

/** Ce qu'une erreur veut dire, en clair ; une raison inconnue est montrée telle quelle. */
function histStatus(e: HistEntry): { text: string; bad: boolean } | null {
  if (e.status === 'progress') return { text: e.error === 'waiting' ? t('hist.waiting', { name: e.deviceName ?? '' }) : t('hist.inProgress'), bad: false }
  if (e.status !== 'error') return null
  const key = 'err.' + (e.error ?? '')
  const known = t(key)
  return { text: known !== key ? known : e.error || t('err.internal'), bad: true }
}

function renderHistory() {
  if (!state) return
  const all = state.history
  $('histEmpty').classList.toggle('hidden', all.length > 0)
  const filters = $('histFilters')
  filters.classList.toggle('hidden', all.length === 0)
  filters.innerHTML = ''
  for (const f of ['all', 'media', 'files', 'texts'] as const) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'chip' + (f === histFilter ? ' on' : '')
    b.setAttribute('role', 'radio')
    b.setAttribute('aria-checked', String(f === histFilter))
    b.textContent = t('hist.f.' + f)
    b.onclick = () => {
      histFilter = f
      renderHistory()
    }
    filters.append(b)
  }
  const shown = all.filter((e) => histFilter === 'all' || histGroup(e) === histFilter).slice(0, 120)
  $('histNoMatch').classList.toggle('hidden', all.length === 0 || shown.length > 0)
  const box = $('historyList')
  box.innerHTML = ''
  let day = ''
  let list: HTMLUListElement | null = null
  for (const e of shown) {
    const label = dayLabel(e.ts)
    if (label !== day || !list) {
      day = label
      const h = document.createElement('h3')
      h.className = 'day'
      h.textContent = label
      list = document.createElement('ul')
      list.className = 'hist'
      box.append(h, list)
    }
    list.append(historyRow(e))
  }
}

function historyRow(e: HistEntry): HTMLLIElement {
  const li = document.createElement('li')
  const fname = e.name ?? ''
  const preview = e.preview ?? ''
  const link = e.kind !== 'file' && isLink(preview)
  const main = document.createElement('div')
  main.className = 'hmain'
  const name = document.createElement('div')
  name.className = 'hname' + (e.kind === 'file' || link ? '' : ' soft')
  name.textContent = e.kind === 'file' ? fname || t('hist.file') : link ? domainOf(preview) : preview || t('hist.text')
  const sub = document.createElement('div')
  sub.className = 'hsub'
  const who = e.deviceName ? t(e.dir === 'in' ? 'hist.from' : 'hist.to', { name: e.deviceName }) : ''
  const time = new Date(e.ts).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
  const kind = e.kind === 'file' ? [fileKind(fname).cls === 'app' ? t('hist.program') : '', fmtSize(e.size ?? 0)].filter(Boolean).join(' · ') : ''
  sub.textContent = [who, kind, time].filter(Boolean).join(' · ')
  const st = histStatus(e)
  if (st) {
    const s = document.createElement('span')
    if (st.bad) s.className = 'bad'
    s.textContent = ` · ${st.text}`
    sub.append(s)
  }
  main.append(name, sub)
  let badge = e.kind === 'file' ? fileBadge(fname) : typeBadge(link ? 'link' : 'text')
  if (e.status === 'error') {
    // le type reste visible, l'alerte posée dans le coin
    const both = document.createElement('span')
    both.className = 'ftw'
    both.append(badge, typeBadge('alert'))
    badge = both
  }
  if (e.dir === 'in' && e.kind === 'file' && e.status === 'ok') {
    // fichier reçu : la ligne l'ouvre, le bouton dossier le montre
    li.append(receivedOpener(e.id, fname, receivedThumb(e.id, fname, badge), main), revealButton(e.id, fname))
    return li
  }
  li.append(badge, main)
  if (link) li.append(iconButton(ICON.open, t('clip.open'), () => void postJSON('/open-url', { url: preview.trim() }).catch((err) => toast((err as Error).message))))
  // aperçu de 160 caractères : proposé à la copie seulement s'il est entier
  if (e.kind !== 'file' && preview && preview.length < 160) li.append(iconButton(ICON.copy, t('clip.copy'), () => void copy(preview)))
  return li
}

function iconButton(icon: string, label: string, onclick: () => void): HTMLButtonElement {
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'hbtn icon'
  b.title = label
  b.setAttribute('aria-label', label)
  b.innerHTML = icon
  b.onclick = onclick
  return b
}

const activeDevices = (): DevicePub[] => (state ? state.devices.filter((d) => d.status === 'active') : [])
const activePhones = (): DevicePub[] => activeDevices().filter((d) => !d.computer)

/** Destinataire des envois du PC : seulement avec plusieurs téléphones. Un
 *  seul téléphone (ou aucun) : rien à choisir, le PC décide comme avant. */
function sendTarget(): string | undefined {
  const active = activeDevices()
  if (active.length < 2) return undefined
  if (sendChoice === 'all' || active.some((d) => d.id === sendChoice)) return sendChoice as string
  const proposed = state?.sendTo
  if (proposed === 'all' || active.some((d) => d.id === proposed)) return proposed
  return active[0]?.id
}

/** « pour … » sous un élément en attente, quand plusieurs téléphones existent. */
function outboxTargetLabel(item: OutboxEntry): string | undefined {
  if (!state) return undefined
  const active = activePhones()
  if (!item.to) return active.length >= 2 ? t('outbox.forAll') : undefined
  // un seul téléphone, et l'élément est pour lui (réservé à l'ouverture de la
  // fenêtre d'appairage) : rien à préciser
  if (active.length === 1 && item.to.includes(active[0]!.id)) return undefined
  if (active.length >= 2 && active.every((d) => item.to!.includes(d.id))) return t('outbox.forAll')
  const names = item.to.map((id) => state!.devices.find((d) => d.id === id)?.name).filter((n): n is string => !!n)
  return names.length ? t('outbox.for', { name: names.join(', ') }) : t('outbox.forRemoved')
}

/** « Vers iPhone : 42 % · 31 Mo/s · encore 12 s » sous un fichier qui part. */
function showOutboxProgress(itemId: string) {
  const p = outboxProgress.get(itemId)
  const sub = outboxSubs.get(itemId)
  if (!p || !sub) return
  // téléchargement interrompu : la ligne redevient normale au prochain affichage
  if (Date.now() - p.at > 15_000) return void outboxProgress.delete(itemId)
  sub.textContent = t('outbox.sendingTo', { name: p.deviceName, progress: progressText(lang, p.bytes, p.size, p.meter.rate()) })
}

/** Nom de l'appareil choisi (le seul, le dernier utilisé, ou tous). */
function sendTargetName(): string | undefined {
  const to = sendTarget()
  if (to === 'all') return t('home.all')
  const all = activeDevices()
  return (to ? all.find((d) => d.id === to) : all[0])?.name
}

function renderOutbox() {
  if (!state) return
  const list = $('outboxList')
  list.innerHTML = ''
  outboxSubs.clear()
  $('outboxBox').classList.toggle('hidden', state.outbox.length === 0)
  for (const item of state.outbox) {
    const li = document.createElement('li')
    const icon = item.kind === 'text' ? typeBadge('text') : fileBadge(item.name ?? '')
    const main = document.createElement('div')
    main.className = 'hmain'
    const name = document.createElement('div')
    name.className = 'hname'
    name.textContent = item.kind === 'text' ? (item.preview ?? t('hist.text')) : (item.name ?? t('hist.file'))
    const sub = document.createElement('div')
    sub.className = 'hsub'
    const picked = Object.keys(item.downloads).length > 0
    const target = outboxTargetLabel(item)
    sub.textContent = [item.kind === 'file' ? fmtSize(item.size ?? 0) : t('hist.text'), target, picked ? t('outbox.downloaded') : t('outbox.waiting'), rel(item.createdAt)]
      .filter(Boolean)
      .join(' · ')
    main.append(name, sub)
    outboxSubs.set(item.id, sub)
    showOutboxProgress(item.id)
    const del = document.createElement('button')
    del.className = 'hbtn x'
    del.innerHTML = ICON.close
    del.title = t('common.remove')
    del.setAttribute('aria-label', t('common.remove'))
    del.onclick = () => void postJSON(`/outbox/${item.id}/remove`, {}).then(refresh)
    li.append(icon, main, del)
    list.appendChild(li)
  }
}

function applyTheme(theme: 'system' | 'light' | 'dark') {
  if (theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', theme)
}

function renderSettings() {
  if (!state) return
  ;($('setTheme') as unknown as HTMLSelectElement).value = state.config.theme
  ;($('setLang') as unknown as HTMLSelectElement).value = state.config.lang
  ;($('setName') as unknown as HTMLInputElement).value = state.config.deviceName
  ;($('setDir') as unknown as HTMLInputElement).value = state.config.downloadDir
  ;($('setMax') as unknown as HTMLSelectElement).value = String(state.config.maxFileMB)
  ;($('setApproval') as unknown as HTMLInputElement).checked = state.config.requireApproval
  // Flitdrop Pro : synchro automatique du presse-papiers réservée à Pro en
  // gratuit (grisée ; toujours ouverte pour une installation d'avant Flitdrop
  // Pro), dossiers par mois cachés quand le mode payant est coupé
  const plan = proPlan()
  const locked = plan === 'free'
  const legacy = state.pro?.legacy === true
  const clipLocked = locked && !legacy
  const clipBox = $('setClipboard') as unknown as HTMLInputElement
  clipBox.checked = state.config.clipboardAutoPush && !clipLocked
  clipBox.disabled = clipLocked
  const monthBox = $('setMonthFolders') as unknown as HTMLInputElement
  monthBox.checked = state.config.sortPhotosByMonth !== false && (plan === 'trial' || plan === 'pro')
  monthBox.disabled = locked
  $('setMonthRow').classList.toggle('hidden', plan === 'off' || state.config.sortPhotosByMonth === undefined)
  for (const [id, rowLocked, free] of [
    ['setClipboardRow', clipLocked, legacy],
    ['setMonthRow', locked, false],
  ] as const) {
    const row = $(id)
    row.classList.toggle('locked', rowLocked)
    row.querySelector('[data-pro-badge]')?.classList.toggle('hidden', free || (plan !== 'free' && plan !== 'trial'))
    row.title = rowLocked ? t('pro.only') : ''
  }
  ;($('setShortcuts') as unknown as HTMLInputElement).checked = state.config.shortcutsEnabled
  ;($('setAutoUpdate') as unknown as HTMLInputElement).checked = state.config.autoUpdate
  $('setShellMenuRow').classList.toggle('hidden', typeof state.config.shellMenu !== 'boolean' || hostOs === 'linux')
  ;($('setSounds') as unknown as HTMLInputElement).checked = state.config.sounds
  setSounds(state.config.sounds)
  ;($('setShellMenu') as unknown as HTMLInputElement).checked = state.config.shellMenu !== false
  $('setShellMenuHint').textContent = t(hostOs === 'mac' ? 'set.shellMenuMac' : 'set.shellMenuWin')
  ;($('setClipHistory') as unknown as HTMLInputElement).checked = state.config.clipHistoryEnabled
  ;($('setClipMax') as unknown as HTMLSelectElement).value = String(state.config.clipHistoryMaxItems)
  ;($('setClipDays') as unknown as HTMLSelectElement).value = String(state.config.clipHistoryMaxDays)
  ;($('setBasicStats') as unknown as HTMLInputElement).checked = state.config.basicStats || state.config.telemetryConsent
  ;($('setTelemetry') as unknown as HTMLInputElement).checked = state.config.telemetryConsent
  // réglage du système : seulement dans l'app de bureau
  const autostart = state.autostart
  $('setAutostartRow').classList.toggle('hidden', typeof autostart !== 'boolean')
  ;($('setAutostart') as unknown as HTMLInputElement).checked = autostart === true
  renderShortcutSection()
}

/** Classe un texte du presse-papiers pour un affichage riche façon Paste :
 *  lien, image, vidéo YouTube, e-mail, couleur, code, ou texte simple. */
interface ClipKind {
  kind: 'youtube' | 'image' | 'link' | 'email' | 'color' | 'code' | 'text'
  label: string
  domain?: string
  thumb?: string
}
const clipKinds = new Map<string, ClipKind>()
function classifyClip(text: string): ClipKind {
  // texte long : du texte, sans passer par les expressions (un texte piégé
  // de 100 000 caractères gelait la fenêtre de longues secondes) ; mémorisé,
  // chaque élément n'est classé qu'une fois
  if (text.length > 2048) return { kind: 'text', label: tr(lang, 'clip.kind.text') }
  const hit = clipKinds.get(text)
  if (hit) return hit
  const k = classifyShort(text)
  if (clipKinds.size > 500) clipKinds.clear()
  clipKinds.set(text, k)
  return k
}
function classifyShort(text: string): ClipKind {
  const t = text.trim()
  const yt = t.match(/^https?:\/\/(?:www\.|m\.)?(?:youtube\.com\/watch\?[^ ]*v=|youtu\.be\/)([\w-]{11})/i)
  if (yt) return { kind: 'youtube', label: tr(lang, 'clip.kind.youtube'), domain: 'youtube.com', thumb: `https://i.ytimg.com/vi/${yt[1]}/mqdefault.jpg` }
  if (/^https?:\/\/\S+$/i.test(t) && !/\s/.test(t)) {
    let domain = t
    try {
      domain = new URL(t).hostname.replace(/^www\./, '')
    } catch {
      // garde le texte brut comme domaine
    }
    // adresse d'image : jamais chargée (une image distante dirait à son site
    // que ce PC regarde, et quand) ; seule la vignette YouTube est montrée
    if (/\.(png|jpe?g|gif|webp|avif|bmp|svg)(\?\S*)?$/i.test(t)) return { kind: 'image', label: tr(lang, 'clip.kind.image'), domain }
    return { kind: 'link', label: tr(lang, 'clip.kind.link'), domain }
  }
  if (/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(t)) return { kind: 'email', label: tr(lang, 'clip.kind.email') }
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(t) || /^rgba?\([\d.,\s%/]+\)$/i.test(t)) return { kind: 'color', label: tr(lang, 'clip.kind.color') }
  if (/[{};=()<>]/.test(t) && /\n/.test(t)) return { kind: 'code', label: tr(lang, 'clip.kind.code') }
  return { kind: 'text', label: tr(lang, 'clip.kind.text') }
}

let clipFilter = ''
function renderClipHistory() {
  if (!state) return
  const list = $('clipList')
  list.innerHTML = ''
  const enabled = state.config.clipHistoryEnabled
  const q = clipFilter.trim().toLowerCase()
  const items = state.clipHistory.filter((e) => !q || e.text.toLowerCase().includes(q))
  $('clipDisabled').classList.toggle('hidden', enabled)
  $('clipEmpty').classList.toggle('hidden', !enabled || items.length > 0 || q.length > 0)
  // version gratuite : les 20 derniers textes, le reste est gardé
  const hint = $('clipFreeHint')
  const limited = enabled && proPlan() === 'free' && (state.clipHidden ?? 0) > 0
  hint.classList.toggle('hidden', !limited)
  if (limited) hint.textContent = t('clip.freeLimit', { n: 20 })
  for (const e of items.slice(0, 200)) {
    const isImg = e.kind === 'image' && !!e.image
    const c: ClipKind = isImg ? { kind: 'image', label: t('clip.kind.image') } : classifyClip(e.text)
    const li = document.createElement('li')
    // le contenu d'abord : un clic le recopie
    const body = document.createElement('button')
    body.type = 'button'
    body.className = 'clip-body'
    body.title = t('clip.copy')
    const pic = isImg ? e.image?.thumb : c.thumb
    if (pic) {
      const img = document.createElement('img')
      img.className = 'clip-pic' + (isImg ? '' : ' cover')
      img.loading = 'lazy'
      img.src = pic
      img.alt = c.label
      img.onerror = () => img.remove()
      body.append(img)
    }
    if (c.kind === 'color') {
      const sw = document.createElement('span')
      sw.className = 'clip-swatch'
      sw.style.background = e.text.trim()
      body.append(sw)
    }
    if (c.domain) {
      const dom = document.createElement('span')
      dom.className = 'clip-domain'
      dom.append(typeBadge('link'), c.domain)
      body.append(dom)
    }
    if (!isImg) {
      const txt = document.createElement('div')
      txt.className = 'clip-text' + (c.kind === 'code' ? ' code' : c.domain ? ' link' : '')
      txt.textContent = e.text.length > 600 ? e.text.slice(0, 600) + '…' : e.text
      body.append(txt)
    }
    body.onclick = () => void postJSON(`/cliphistory/${e.id}/copy`, {}).then(() => (void play('copy'), toast(t('common.copied')))).catch(() => toast(t('common.copyFailed')))
    const foot = document.createElement('div')
    foot.className = 'clip-foot'
    const when = document.createElement('span')
    when.textContent = [e.source === 'pc' ? '' : t('clip.received', { name: e.source }), rel(e.ts)].filter(Boolean).join(' · ')
    const acts = document.createElement('div')
    acts.className = 'clip-acts'
    if (c.domain) acts.append(iconButton(ICON.open, t('clip.open'), () => void postJSON('/open-url', { url: e.text.trim() }).catch((err) => toast((err as Error).message))))
    const label = sendTargetName()
    if (label)
      acts.append(
        iconButton(ICON.up, t('menu.sendTo', { name: label }), () =>
          void postJSON(`/cliphistory/${e.id}/tophone`, { to: sendTarget() })
            .then(() => toast(t('toast.sentTo', { name: label })))
            .catch((err) => toast((err as Error).message))
        )
      )
    acts.append(iconButton(ICON.close, t('common.remove'), () => void postJSON(`/cliphistory/${e.id}/remove`, {}).then(refresh)))
    foot.append(when, acts)
    li.append(body, foot)
    list.appendChild(li)
  }
}

function renderShortcutSection() {
  if (!state) return
  const sel = $('shortcutDevice') as unknown as HTMLSelectElement
  const previous = currentDeviceId ?? sel.value
  sel.innerHTML = ''
  const active = state.devices.filter((d) => d.status === 'active')
  if (active.length === 0) {
    const opt = document.createElement('option')
    opt.textContent = t('sc.pairFirst')
    opt.value = ''
    sel.appendChild(opt)
    $('shortcutInfo').innerHTML = ''
    return
  }
  for (const d of active) {
    const opt = document.createElement('option')
    opt.value = d.id
    opt.textContent = d.name
    sel.appendChild(opt)
  }
  if (active.some((d) => d.id === previous)) sel.value = previous
  const dev = active.find((d) => d.id === sel.value) ?? active[0]
  if (!dev) return
  const host = state.hostname.replace(/\.local$/i, '')
  const base = `http://${host}.local:${state.config.port}`
  const ipBase = `http://${state.ips[0] ?? '127.0.0.1'}:${state.config.port}`
  const rows: { lbl: string; url: string }[] = [
    { lbl: t('sc.rowFiles'), url: `${base}/api/shortcut/upload?t=${dev.shortcutToken}` },
    { lbl: t('sc.rowText'), url: `${base}/api/shortcut/text?t=${dev.shortcutToken}` },
    { lbl: t('sc.rowClip'), url: `${base}/api/shortcut/clipboard?t=${dev.shortcutToken}` },
    { lbl: t('sc.rowFallback'), url: `${ipBase}/api/shortcut/upload?t=${dev.shortcutToken}` },
  ]
  const box = $('shortcutInfo')
  box.innerHTML = ''
  for (const r of rows) {
    const row = document.createElement('div')
    row.className = 'sc-row'
    const lbl = document.createElement('span')
    lbl.className = 'lbl'
    lbl.textContent = r.lbl
    const url = document.createElement('span')
    url.className = 'url'
    url.textContent = r.url
    const btn = document.createElement('button')
    btn.className = 'hbtn'
    btn.textContent = t('clip.copy')
    btn.onclick = () => void copy(r.url)
    row.append(lbl, url, btn)
    box.appendChild(row)
  }
}

function renderAll() {
  if (!state) return
  // aligne la langue sur le réglage serveur (auto -> langue du navigateur)
  const wanted = resolveLang(state.config.lang, langFrom(navigator.language))
  if (wanted !== lang) {
    lang = wanted
    applyI18n(lang)
  }
  applyTheme(state.config.theme)
  $('pcNameHead').textContent = state.config.deviceName
  $('netInfo').textContent = `${state.ips[0] ?? '127.0.0.1'}:${state.config.port}`
  $('versionTag').textContent = 'v' + state.version
  renderDevices()
  renderHistory()
  viewTitle()
  renderOutbox()
  renderClipHistory()
  renderSettings()
  renderHost()
  renderGuide()
  renderProSection()
  renderProCard()
}

// ---------- premier envoi guidé ----------

/** Un téléphone appairé et rien encore échangé : une seule grande étape
 *  (carte du radar). Dans la fenêtre d'appairage qui vient de réussir, la
 *  même étape en grand, puis « ça marche » dès que le premier envoi arrive. */
function renderGuide() {
  if (!state) return
  // absent d'un coeur plus ancien : pas de guide
  const done = state.config.firstTransferDone !== false
  $('guideCard').classList.toggle('hidden', done || activePhones().length === 0)
  const next = $('pairNext')
  next.classList.toggle('hidden', !(pairPaired && pairGuide))
  next.classList.toggle('done', done)
  $('pairNextTitle').textContent = done ? t('guide.done') : t('guide.title')
  $('pairNextBody').textContent = done ? t('guide.doneBody') : t('guide.body')
}

// ---------- demande de note ----------

/** Petite carte après 3 transferts réussis (jamais par-dessus l'accueil ni
 *  en même temps que la question des statistiques). */
function renderRate() {
  const welcomeOpen = !$('welcomeModal').classList.contains('hidden')
  const consentShown = !$('consentCard').classList.contains('hidden')
  $('rateCard').classList.toggle('hidden', !state?.rate || welcomeOpen || consentShown)
}

async function answerRate(action: 'rate' | 'later') {
  $('rateCard').classList.add('hidden')
  if (state) state.rate = false
  try {
    await postJSON('/rate', { action })
    if (action === 'rate') toast(t('rate.thanks'))
  } catch {
    // déjà répondu ailleurs : la carte reste cachée
  }
  void refresh()
}

// Fenêtre cachée (barre des tâches, démarrage caché) : on ne redessine rien
// pour une page que personne ne voit. On le note et on rattrape d'un coup à la
// réapparition. Le tout premier chargement passe toujours (state encore vide).
let dirty = false
async function refresh() {
  if (document.hidden && state) {
    dirty = true
    return
  }
  dirty = false
  state = await api<State>('/state')
  renderAll()
  renderConsentCard()
  renderRate()
}

// ---------- état du système (app de bureau) ----------

// « Plus tard » : la carte se cache pour cette version jusqu'au prochain
// lancement, ou jusqu'à une vérification demandée à la main (menu de l'icône)
let macUpdateLater = ''
const macUpdateKey = (upd: { version: string; reveal?: number } | null | undefined) => (upd ? `${upd.version}|${upd.reveal ?? 0}` : '')
function renderHost() {
  const host = state?.host
  const upd = host?.macUpdate ?? null
  $('macUpdateCard').classList.toggle('hidden', !upd || macUpdateKey(upd) === macUpdateLater)
  if (upd) $('macUpdateBody').textContent = t('macupd.body', { v: upd.version })
  $('loginApproval').classList.toggle('hidden', !host?.loginItemNeedsApproval)
  renderFirewall()
}

// ---------- pare-feu de Windows ----------

// « Plus tard » sur la carte du Radar : cachée jusqu'au prochain résultat
let fwLaterKey = ''
const fwKey = (f: NonNullable<State['firewall']>) => `${f.problem}|${f.repair}|${f.fixed}`

/** Carte « Windows bloque peut-être ton téléphone », sur le Radar et dans la
 *  fenêtre d'appairage : ce qui bloque, « Réparer », et les 3 étapes à faire
 *  soi-même. Rien sans vérification (Mac, Linux) ni problème trouvé. */
function renderFirewall() {
  const f = state?.firewall ?? null
  const busy = !!f && (f.checking || f.repairing)
  const show = !!f && (!!f.problem || f.fixed)
  for (const id of ['fwCard', 'pairFw']) {
    const root = $(id)
    const hidden = !show || (id === 'fwCard' && !!f && fwKey(f) === fwLaterKey)
    root.classList.toggle('hidden', hidden)
    if (hidden || !f) continue
    const q = <T extends HTMLElement = HTMLElement>(sel: string) => root.querySelector(sel) as T
    const fixed = f.fixed && !f.problem
    root.classList.toggle('fixed', fixed)
    q('.fw-title').textContent = fixed ? t('fw.titleFixed') : t('fw.title')
    // ce que la carte propose : « Réparer », ou seulement les étapes quand
    // une règle n'y changerait rien (tout bloquer, pare-feu géré)
    const blocker = f.problem ? (f.blocker ?? null) : null
    const body = fixed
      ? 'fw.bodyFixed'
      : f.problem === 'public'
        ? 'fw.body.public'
        : blocker === 'blockAll'
          ? 'fw.body.blockAll'
          : blocker === 'managed'
            ? 'fw.body.managed'
            : 'fw.body.rule'
    q('.fw-body').textContent = t(body)
    // ligne d'état : en cours, refusé, raté
    let status = ''
    if (f.repairing) status = t('fw.repairing')
    else if (f.checking) status = t('fw.checking')
    else if (f.problem && f.repair === 'cancelled') status = t('fw.cancelled')
    else if (f.problem && f.repair === 'failed') status = t('fw.failed')
    else if (f.problem && f.repair === 'ok') status = t('fw.notYet')
    const st = q('.fw-status')
    st.textContent = status
    st.classList.toggle('hidden', !status)
    const fix = q<HTMLButtonElement>('.fw-fix')
    fix.classList.toggle('hidden', fixed || !!blocker)
    fix.disabled = busy
    // dit avant le clic ce que la règle ouvre : sur un réseau public, tous
    // les réseaux publics (café, hôtel)
    const note = q('.fw-note')
    note.classList.toggle('hidden', fixed || !!blocker)
    note.textContent = t(f.publicToo ? 'fw.fixNotePublic' : 'fw.fixNote')
    const later = root.querySelector<HTMLButtonElement>('.fw-later')
    if (later) later.textContent = fixed ? t('fw.ok') : t('fw.later')
    const manual = q<HTMLDetailsElement>('.fw-manual')
    manual.classList.toggle('hidden', fixed)
    // les étapes suivent ce qui bloque : type de réseau, règle du pare-feu,
    // « tout bloquer » ou pare-feu géré
    const keys = firewallStepKeys(f.problem, blocker, !!f.noRule)
    const cols = t(f.network === 'domain' ? 'fw.cols.domain' : f.publicToo ? 'fw.cols.both' : 'fw.cols.private')
    const steps = q('.fw-steps')
    const stepsKey = keys.join(',') + cols + lang
    const changed = steps.dataset.kind !== stepsKey
    if (changed) {
      steps.dataset.kind = stepsKey
      steps.innerHTML = keys.map((k) => `<li>${t(k, { cols })}</li>`).join('')
    }
    // réparation refusée par Windows ou sans effet, ou rien à réparer d'un
    // clic : les étapes s'ouvrent. Wifi public : passer en réseau privé est
    // la vraie solution, les étapes sont montrées d'emblée.
    if (f.problem && !busy && (f.repair === 'failed' || f.repair === 'ok')) manual.open = true
    if (f.problem && changed && (f.problem === 'public' || blocker)) manual.open = true
    q<HTMLButtonElement>('.fw-again').disabled = busy
  }
}

async function firewallRepair() {
  try {
    await postJSON('/firewall/repair', {})
  } catch (e) {
    toast((e as Error).message)
  }
  void refresh()
}

async function firewallAgain() {
  try {
    await postJSON('/firewall/check', {})
  } catch (e) {
    toast((e as Error).message)
  }
  void refresh()
}

const hostAction = (action: 'openMacUpdate' | 'openLoginItems') =>
  postJSON('/host/action', { action }).catch((e) => toast((e as Error).message))

function syncVisibility() {
  document.documentElement.classList.toggle('paused', document.hidden || !document.hasFocus())
  // compte à rebours du code d'appairage : arrêté fenêtre cachée, repris ici
  tickPair()
  if (document.hidden) return
  if (dirty) void refresh()
  // les points « en ligne » dépendent de l'heure : on les remet à jour
  else renderDevices()
}
syncVisibility()
document.addEventListener('visibilitychange', syncVisibility)
window.addEventListener('focus', syncVisibility)
window.addEventListener('blur', () => document.documentElement.classList.add('paused'))

// ---------- question « aider à améliorer » ----------

/** Carte en haut de la fenêtre (pas une fenêtre surgissante) pour les
 *  personnes qui n'ont jamais répondu, par ex. après une mise à jour. Masquée
 *  tant que l'écran d'accueil, qui pose la même question, est ouvert. */
function renderConsentCard() {
  const welcomePending = localStorage.getItem('fd_onboard') !== '1' || !$('welcomeModal').classList.contains('hidden')
  $('consentCard').classList.toggle('hidden', !state || state.config.telemetryAsked || welcomePending)
  noticeSeen()
}

/** Les statistiques de base ne partent qu'une fois leur annonce (carte ou
 *  accueil) réellement affichée, fenêtre visible : on le signale au serveur
 *  local, une seule fois. Fenêtre cachée (lancement à l'ouverture de session),
 *  on attend qu'elle apparaisse. */
let noticePosted = false
function noticeSeen() {
  if (noticePosted || !state || state.config.basicNoticeShown || document.visibilityState !== 'visible') return
  const card = !$('consentCard').classList.contains('hidden')
  const welcome = !$('welcomeModal').classList.contains('hidden') && !$('welcomeConsent').classList.contains('hidden')
  if (!card && !welcome) return
  noticePosted = true
  void postJSON('/telemetry/notice', {})
    .then(() => {
      if (state) state.config.basicNoticeShown = true
    })
    .catch(() => {
      noticePosted = false
    })
}
document.addEventListener('visibilitychange', noticeSeen)

// ancien identifiant d'installation gardé par la page (versions 0.5 à 0.6.3) :
// l'identifiant vit désormais dans la config du PC, celui-ci ne sert plus
try {
  localStorage.removeItem('fd_iid')
} catch {
  // stockage indisponible : rien à nettoyer
}

/** Page de confidentialité du site, ouverte dans le navigateur du système. */
function openPrivacy() {
  void postJSON('/open-url', { url: 'https://flitdrop.com/privacy' }).catch(() => toast(t('common.copyFailed')))
}

async function chooseTelemetry(choice: 'full' | 'basic_only' | 'none', where: 'welcome' | 'prompt' | 'settings') {
  await postJSON('/telemetry/choice', { choice, where })
  if (state) {
    state.config.telemetryAsked = true
    state.config.telemetryConsent = choice === 'full'
    state.config.basicStats = choice !== 'none'
  }
}

// ---------- flux temps réel ----------

function feedCardBase(): HTMLLIElement {
  const li = document.createElement('li')
  li.className = 'fcard'
  $('feedBox').classList.remove('hidden')
  const list = $('feedList')
  list.prepend(li)
  while (list.children.length > 6) list.lastChild?.remove()
  return li
}

function feedTransferStart(d: { id: string; name: string; size: number; deviceName: string }) {
  const li = feedCardBase()
  const head = document.createElement('div')
  head.className = 'fhead'
  const name = document.createElement('div')
  name.className = 'fname'
  name.textContent = d.name
  head.appendChild(name)
  const sub = document.createElement('div')
  sub.className = 'fsub'
  sub.textContent = t('feed.receiving', { name: d.deviceName })
  const bar = document.createElement('div')
  bar.className = 'fbar'
  const fill = document.createElement('span')
  bar.appendChild(fill)
  li.append(head, sub, bar)
  progressCards.set(d.id, { li, bar: fill, sub, meter: new SpeedMeter() })
}

function feedTransferDone(d: { id: string; historyId?: string; name: string; size: number; deviceName: string }) {
  const found = progressCards.get(d.id)
  const li = found?.li ?? feedCardBase()
  li.innerHTML = ''
  li.classList.add('done')
  // miniature, nom et taille : un clic ouvre le fichier ; le bouton dossier
  // le montre dans son dossier
  const icon = fileBadge(d.name)
  const text = document.createElement('div')
  text.className = 'ftexts'
  const name = document.createElement('div')
  name.className = 'fname'
  name.textContent = d.name
  const sub = document.createElement('div')
  sub.className = 'fsub'
  sub.textContent = `${fmtSize(d.size)} · ${t('hist.from', { name: d.deviceName })}`
  text.append(name, sub)
  const row = document.createElement('div')
  row.className = 'frow'
  row.append(receivedOpener(d.historyId, d.name, receivedThumb(d.historyId, d.name, icon), text), revealButton(d.historyId, d.name))
  li.append(row)
  progressCards.delete(d.id)
}

function feedText(d: { deviceName: string; mode: string; copied: boolean; text: string }) {
  const li = feedCardBase()
  const head = document.createElement('div')
  head.className = 'fhead'
  const name = document.createElement('div')
  name.className = 'fname'
  name.textContent = d.copied ? t('feed.textCopied') : t('clip.received', { name: d.deviceName })
  head.appendChild(name)
  const sub = document.createElement('div')
  sub.className = 'fsub'
  sub.textContent = t('hist.from', { name: d.deviceName })
  const txt = document.createElement('div')
  txt.className = 'ftext'
  txt.textContent = d.text
  const btn = document.createElement('button')
  btn.className = 'hbtn'
  btn.textContent = t('feed.copyAgain')
  btn.onclick = () => void copy(d.text)
  li.append(head, sub, txt, btn)
}

function connectWS() {
  const ws = new WebSocket(`ws://${location.host}/ws/ui`)
  ws.onmessage = (ev) => {
    let msg: { type: string; data: unknown }
    try {
      msg = JSON.parse(ev.data as string)
    } catch {
      return
    }
    const data = msg.data
    switch (msg.type) {
      case 'device-paired': {
        // le code scanné peut être l'un des codes renouvelés de cette fenêtre
        const pid = (data as { id?: string }).id
        if (pid && pairIds.has(pid) && isPairOpen() && !(data as { computer?: boolean }).computer) {
          currentPairingId = pid
          pairPaired = true
          // appairé, c'est tout : « Connecté » un instant, puis la fenêtre se
          // ferme seule (le nom se change dans la fiche du téléphone, et la
          // première étape s'affiche en grand sur le radar)
          pairGuide = false
          clearTimeout(pairTimer)
          $('pairHint').classList.add('hidden')
          $('pairScan').classList.add('hidden')
          $('pairCopy').classList.add('hidden')
          const st = $('pairState')
          st.classList.add('ok')
          st.textContent = t('pair.connected')
          renderGuide()
          setTimeout(() => {
            if (isPairOpen() && pairPaired && currentPairingId === pid) {
              closePairModal()
              void refresh()
            }
          }, 1400)
        }
        void play('linked')
        // un ordinateur vient d'être relié (d'ici ou de l'autre) : c'est fini
        if ((data as { computer?: boolean }).computer) {
          if (isPairOpen()) closePairModal()
          toast(t('peer.done', { name: (data as { name?: string }).name ?? '' }))
        } else toast(t('toast.devicePaired'), (data as { name?: string }).name)
        void refresh()
        break
      }
      case 'device-online':
      case 'device-revoked':
      case 'settings-changed':
      case 'host-changed':
      // premier transfert réussi, demande de note due ou répondue
      case 'milestone':
        void refresh()
        break
      case 'transfer-start':
        feedTransferStart(data as { id: string; name: string; size: number; deviceName: string })
        break
      case 'transfer-progress': {
        const pd = data as { deviceId?: string; bytes: number; size: number }
        setBusy(pd.deviceId, pd.bytes, pd.size, 'in')
        const card = progressCards.get((data as { id: string }).id)
        if (card) {
          const { bytes, size } = data as { bytes: number; size: number }
          const pct = Math.min(100, Math.round((bytes / size) * 100))
          card.bar.style.width = pct + '%'
          // vitesse réelle des dernières secondes et temps restant
          card.meter.add(bytes)
          card.sub.textContent = progressText(lang, bytes, size, card.meter.rate())
        }
        break
      }
      case 'transfer-done':
        endBusy(idByName((data as { deviceName?: string }).deviceName), true, 'here')
        void play('receive')
        feedTransferDone(data as { id: string; name: string; size: number; deviceName: string })
        void refresh()
        break
      case 'transfer-error': {
        const d = data as { id: string; name: string; reason: string }
        const card = progressCards.get(d.id)
        if (card) {
          card.li.classList.add('err')
          card.sub.textContent = d.reason
          progressCards.delete(d.id)
        }
        void refresh()
        break
      }
      case 'text-received':
        feedText(data as { deviceName: string; mode: string; copied: boolean; text: string })
        void refresh()
        break
      case 'approval-request': {
        // une demande à la fois, dans l'ordre : une deuxième ne remplace plus
        // la première sous le clic (photo.jpg validé... devenu evil.exe)
        approvals.push(data as Approval)
        if (approvals.length === 1) showApproval()
        break
      }
      case 'approval-expired': {
        const id = (data as { id?: string }).id
        const i = approvals.findIndex((a) => a.id === id)
        if (i === 0) nextApproval()
        else if (i > 0) approvals.splice(i, 1)
        break
      }
      case 'outbox-progress': {
        const d = data as { itemId: string; bytes: number; size: number; deviceName?: string; ended?: boolean }
        clearTimeout(outboxProgressEnd.get(d.itemId))
        outboxProgressEnd.delete(d.itemId)
        if (d.ended) endBusy(idByName(d.deviceName), false)
        else setBusy(idByName(d.deviceName), d.bytes, d.size, 'out')
        if (d.ended) {
          // téléchargement interrompu : la ligne redevient normale tout de suite
          if (outboxProgress.delete(d.itemId)) renderOutbox()
          break
        }
        // plus aucune nouvelle pendant 15 s (PC d'une version sans le signal de
        // fin, connexion perdue) : la ligne redevient normale d'elle-même, un
        // seul minuteur par fichier, aucun sondage
        outboxProgressEnd.set(
          d.itemId,
          setTimeout(() => {
            outboxProgressEnd.delete(d.itemId)
            if (outboxProgress.delete(d.itemId)) renderOutbox()
          }, 15_000)
        )
        let p = outboxProgress.get(d.itemId)
        if (!p) {
          p = { meter: new SpeedMeter(), bytes: 0, size: d.size, deviceName: d.deviceName ?? '', at: 0 }
          outboxProgress.set(d.itemId, p)
        }
        p.bytes = d.bytes
        p.size = d.size
        p.at = Date.now()
        p.meter.add(d.bytes)
        showOutboxProgress(d.itemId)
        break
      }
      case 'outbox-downloaded': {
        const doneId = (data as { itemId?: string }).itemId ?? ''
        outboxProgress.delete(doneId)
        clearTimeout(outboxProgressEnd.get(doneId))
        outboxProgressEnd.delete(doneId)
        const d = data as { name?: string; deviceName?: string }
        endBusy(idByName(d.deviceName), true)
        toast(t('toast.pickedUp'), d.name ? `${d.name} · ${d.deviceName}` : d.deviceName)
        void refresh()
        break
      }
      case 'outbox-changed':
      case 'history-changed':
        void refresh()
        break
      // vers un autre ordinateur
      case 'peer-progress': {
        const d = data as { deviceId: string; bytes: number; size: number }
        setBusy(d.deviceId, d.bytes, d.size, 'out')
        break
      }
      case 'peer-sent': {
        const d = data as { deviceId: string; name: string; deviceName: string }
        endBusy(d.deviceId, true)
        void play('copy')
        toast(t('toast.sentTo', { name: d.deviceName }), d.name)
        void refresh()
        break
      }
      case 'peer-failed': {
        const d = data as { deviceId: string; name: string; deviceName: string; code: string }
        endBusy(d.deviceId, false)
        void play('fail')
        const why = t('err.' + d.code)
        toast(t('toast.notSent', { name: d.deviceName }), why.startsWith('err.') ? d.name : why)
        void refresh()
        break
      }
      case 'nearby-changed':
        if (isPairOpen() && addKind === 'computer') void loadNearby()
        break
      case 'clip-autopushed':
        toast(t('toast.clipSynced'), (data as { preview?: string }).preview)
        break
      case 'cliphistory-changed':
      // Flitdrop Pro : plan, limite du jour, carte
      case 'pro-changed':
        void refresh()
        break
    }
  }
  ws.onclose = () => setTimeout(connectWS, 2500)
}

interface Approval {
  id: string
  deviceName: string
  name: string
  size: number
}
const approvals: Approval[] = []
let currentApprovalId: string | null = null
function showApproval() {
  const d = approvals[0]
  if (!d) {
    currentApprovalId = null
    $('apprModal').classList.add('hidden')
    return
  }
  currentApprovalId = d.id
  $('apprText').textContent = t('appr.body', { name: d.deviceName, file: d.name, size: fmtSize(d.size) })
  $('apprModal').classList.remove('hidden')
  // boutons inactifs un court instant à chaque nouvelle demande : un clic
  // parti pour la précédente ne valide pas celle-ci
  const btns = [$('btnAccept'), $('btnRefuse')] as unknown as HTMLButtonElement[]
  for (const b of btns) b.disabled = true
  setTimeout(() => {
    if (currentApprovalId === d.id) for (const b of btns) b.disabled = false
  }, 700)
}
function nextApproval() {
  approvals.shift()
  showApproval()
}

// ---------- modales ----------

function openDeviceModal(id: string) {
  const dev = state?.devices.find((d) => d.id === id)
  if (!dev) return
  currentDeviceId = id
  $('devTitle').textContent = dev.name
  $('devSeen').textContent = t('device.pairedSeen', { paired: rel(dev.createdAt), seen: rel(dev.lastSeenAt) })
  ;($('devRenameInput') as unknown as HTMLInputElement).value = dev.name
  ;($('devClipShare') as unknown as HTMLInputElement).checked = dev.clipShare === true
  $('devClipShareLabel').textContent = t(dev.computer ? 'device.clipSharePc' : 'device.clipShare')
  $('devClipShareHint').textContent = t(dev.computer ? 'device.clipSharePcHint' : 'device.clipShareHint')
  $('btnDevShortcut').classList.toggle('hidden', lookOf(dev) !== 'ios')
  $('devModal').classList.remove('hidden')
}

// ---------- fenêtre d'appairage ----------

// déclaration de fonction : syncVisibility l'appelle dès le chargement
function isPairOpen(): boolean {
  return !$('pairModal').classList.contains('hidden')
}

/** Demande un code au PC et l'affiche. `renew` : remplace le code d'une
 *  fenêtre restée ouverte, avant qu'il expire. */
async function showPairCode(renew: boolean) {
  const res = (await postJSON('/pair/new', { renew })) as unknown as { deviceId: string; url: string; ttlMs?: number; code?: string }
  pairIds.add(res.deviceId)
  currentPairingId = res.deviceId
  currentPairUrl = res.url
  pairExpiresAt = Date.now() + (typeof res.ttlMs === 'number' && res.ttlMs > 0 ? res.ttlMs : 3 * 60 * 1000)
  if (renew) pairRenewedAt = Date.now()
  ;($('qrImg') as unknown as HTMLImageElement).src = `/api/admin/pair/${res.deviceId}/qr.svg`
  $('pairUrlText').textContent = res.url.split('#')[0] + t('pair.orScan')
  // code à 6 chiffres (absent d'un coeur plus ancien)
  $('pairCodeText').textContent = res.code ?? ''
  $('pairCodeBox').classList.toggle('hidden', !res.code)
  $('peerMyCode').textContent = res.code ?? ''
}

let addKind: 'phone' | 'computer' = 'phone'
let peerTag: string | null = null
function setAddKind(kind: 'phone' | 'computer') {
  addKind = kind
  for (const b of document.querySelectorAll<HTMLElement>('#addKind button')) b.setAttribute('aria-selected', String(b.dataset.kind === kind))
  $('addPhone').classList.toggle('hidden', kind !== 'phone')
  $('addComputer').classList.toggle('hidden', kind !== 'computer')
  if (kind === 'computer') {
    $('peerMsg').classList.add('hidden')
    void loadNearby()
    ;($('peerCode') as unknown as HTMLInputElement).focus()
  }
}

interface NearbyPc {
  tag: string
  name: string
  platform: string
  linked: boolean
}
/** Ordinateurs Flitdrop trouvés sur le réseau, à choisir d'un clic. */
async function loadNearby() {
  const items = ((await api('/nearby').catch(() => ({ items: [] }))) as { items: NearbyPc[] }).items
  const free = items.filter((i) => !i.linked)
  if (!free.some((i) => i.tag === peerTag)) peerTag = free.length === 1 ? free[0]!.tag : null
  const list = $('nearbyList')
  list.innerHTML = ''
  for (const i of items) {
    const look: Look = i.platform === 'mac' || i.platform === 'linux' ? i.platform : 'windows'
    const b = document.createElement('button')
    b.type = 'button'
    b.disabled = i.linked
    b.setAttribute('aria-pressed', String(i.tag === peerTag))
    b.innerHTML = deviceArt(look)
    const n = document.createElement('span')
    n.textContent = i.name
    b.append(n)
    if (i.linked) {
      const sm = document.createElement('small')
      sm.textContent = t('peer.linked')
      b.append(sm)
    }
    b.onclick = () => {
      peerTag = i.tag
      void loadNearby()
      ;($('peerCode') as unknown as HTMLInputElement).focus()
    }
    const li = document.createElement('li')
    li.append(b)
    list.append(li)
  }
  $('nearbyLooking').classList.toggle('hidden', items.length > 0)
}

async function linkComputer() {
  const code = ($('peerCode') as unknown as HTMLInputElement).value
  const host = ($('peerAddr') as unknown as HTMLInputElement).value.trim()
  const btn = $('btnPeerLink') as unknown as HTMLButtonElement
  btn.disabled = true
  $('peerMsg').classList.add('hidden')
  try {
    await postJSON('/peer/pair', { code, ...(host ? { host } : peerTag ? { tag: peerTag } : {}) })
    ;($('peerCode') as unknown as HTMLInputElement).value = ''
    void refresh()
  } catch (e) {
    const msg = (e as Error).message
    $('peerMsg').textContent = msg
    $('peerMsg').classList.remove('hidden')
    if (msg === t('err.peerNotFound')) ($('peerAddrBox') as unknown as HTMLDetailsElement).open = true
  }
  btn.disabled = false
}

/** Une fois par seconde, seulement fenêtre d'appairage ouverte, téléphone
 *  pas encore appairé et page visible : compte à rebours, puis nouveau code
 *  30 s avant l'expiration de l'ancien. Rien ne tourne sinon (fenêtre
 *  fermée, réduite ou cachée) ; syncVisibility relance au retour. */
function tickPair() {
  clearTimeout(pairTimer)
  pairTimer = undefined
  if (!isPairOpen() || pairPaired || document.hidden || pairRenewing) {
    // le temps fenêtre cachée ou réduite ne compte pas pour le pare-feu
    pairLastTick = 0
    return
  }
  const now = Date.now()
  pairVisibleMs = addVisibleMs(pairVisibleMs, pairLastTick, now)
  pairLastTick = now
  // Windows : QR visible 45 s et toujours aucun téléphone. Une seule
  // vérification par ouverture ; le PC refuse si un téléphone a ouvert la page.
  if (firewallCheckDue({ visibleMs: pairVisibleMs, asked: pairFwAsked, paired: pairPaired, available: !!state?.firewall, afterMs: FIREWALL_CHECK_AFTER_MS })) {
    pairFwAsked = true
    void postJSON('/firewall/check', { auto: true }).catch(() => {})
  }
  const st = pairCodeState(now, pairExpiresAt)
  const el = $('pairRenew')
  if (st.renewNow) {
    pairRenewing = true
    void showPairCode(true)
      .then(() => {
        pairRenewing = false
        // annoncé une fois aux lecteurs d'écran (vidé d'abord : le même texte
        // deux fois de suite ne serait pas relu)
        const sr = $('pairRenewSr')
        sr.textContent = ''
        setTimeout(() => (sr.textContent = t('pair.renewed')), 50)
        tickPair()
      })
      .catch(() => {
        // PC injoignable un instant : nouvel essai dans 5 s, pas plus souvent
        pairRenewing = false
        pairTimer = setTimeout(tickPair, 5000)
      })
    return
  }
  const fresh = now - pairRenewedAt < 5000
  el.classList.toggle('fresh', fresh)
  el.textContent = fresh ? t('pair.renewed') : t('pair.renewIn', { time: fmtCountdown(st.renewInMs) })
  pairTimer = setTimeout(tickPair, 1000)
}

async function openPairModal() {
  pairIds = new Set()
  pairPaired = false
  pairGuide = false
  pairRenewedAt = 0
  pairVisibleMs = 0
  pairLastTick = 0
  pairFwAsked = false
  await showPairCode(false)
  const st = $('pairState')
  st.classList.remove('ok')
  st.innerHTML = '<span class="spin"></span>' + t('pair.waiting')
  $('pairRenameRow').classList.add('hidden')
  $('pairHint').classList.remove('hidden')
  $('pairScan').classList.remove('hidden')
  $('pairCopy').classList.remove('hidden')
  $('pairNext').classList.add('hidden')
  $('pairRenew').textContent = ''
  $('pairRenewSr').textContent = ''
  $('pairModal').classList.remove('hidden')
  setAddKind('phone')
  tickPair()
}

/** Ferme la fenêtre d'appairage (Fermer, Terminer) et le signale au PC. */
function closePairModal() {
  currentPairingId = null
  clearTimeout(pairTimer)
  pairTimer = undefined
  $('pairModal').classList.add('hidden')
  void postJSON('/pair/close', {}).catch(() => {})
}

// ---------- interactions ----------

function initUI() {
  document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.view !== currentView) void play('tick')
      glideTo(b.dataset.view ?? 'home')
    }
  })

  $('btnPair').onclick = () => void openPairModal()
  $('btnPair2').onclick = () => void openPairModal()
  for (const b of document.querySelectorAll<HTMLElement>('#addKind button')) b.onclick = () => setAddKind(b.dataset.kind === 'computer' ? 'computer' : 'phone')
  $('peerForm').onsubmit = (e) => {
    e.preventDefault()
    void linkComputer()
  }
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (isPairOpen()) closePairModal()
    $('devModal').classList.add('hidden')
  })
  $('btnPairCancel').onclick = () => {
    closePairModal()
    void refresh()
  }
  $('btnCopyPairLink').onclick = async () => {
    if (!currentPairUrl) return
    try {
      await navigator.clipboard.writeText(currentPairUrl)
      uiEvent('pair_link_copied')
      toast(t('pair.linkCopied'), t('pair.linkCopiedHint'))
    } catch {
      toast(t('pair.copyFailed'))
    }
  }
  $('btnPairDone').onclick = async () => {
    const name = ($('pairRenameInput') as unknown as HTMLInputElement).value.trim()
    if (currentPairingId && name) await postJSON(`/device/${currentPairingId}/rename`, { name }).catch(() => {})
    closePairModal()
    void refresh()
  }

  $('btnDevClose').onclick = () => $('devModal').classList.add('hidden')
  $('btnDevRename').onclick = async () => {
    const name = ($('devRenameInput') as unknown as HTMLInputElement).value.trim()
    if (currentDeviceId && name) {
      await postJSON(`/device/${currentDeviceId}/rename`, { name })
      toast(t('toast.renamed'))
      $('devModal').classList.add('hidden')
      void refresh()
    }
  }
  $('btnDevRevoke').onclick = async () => {
    if (!currentDeviceId) return
    await postJSON(`/device/${currentDeviceId}/revoke`, {})
    toast(t('toast.removed'), t('toast.removedHint'))
    $('devModal').classList.add('hidden')
    void refresh()
  }
  // partage du presse-papiers du PC avec CE téléphone, appliqué aussitôt
  ;($('devClipShare') as unknown as HTMLInputElement).onchange = async () => {
    const box = $('devClipShare') as unknown as HTMLInputElement
    if (!currentDeviceId) return
    try {
      await postJSON(`/device/${currentDeviceId}/clipshare`, { enabled: box.checked })
      toast(t('set.saved'))
    } catch (e) {
      box.checked = !box.checked
      toast((e as Error).message)
    }
    void refresh()
  }
  // lancement à l'ouverture de session : réglage du système, appliqué aussitôt
  ;($('setAutostart') as unknown as HTMLInputElement).onchange = async () => {
    const box = $('setAutostart') as unknown as HTMLInputElement
    try {
      await postJSON('/autostart', { enabled: box.checked })
      toast(t('set.saved'))
    } catch (e) {
      box.checked = !box.checked
      toast(t('set.saveFailed'), (e as Error).message)
    }
    void refresh()
  }
  for (const id of ['fwCard', 'pairFw']) {
    const root = $(id)
    ;(root.querySelector('.fw-fix') as HTMLButtonElement).onclick = () => void firewallRepair()
    ;(root.querySelector('.fw-again') as HTMLButtonElement).onclick = () => void firewallAgain()
    const later = root.querySelector<HTMLButtonElement>('.fw-later')
    if (later)
      later.onclick = () => {
        if (state?.firewall) fwLaterKey = fwKey(state.firewall)
        renderFirewall()
      }
  }
  $('btnRate').onclick = () => void answerRate('rate')
  $('btnRateLater').onclick = () => void answerRate('later')
  $('btnDevShortcut').onclick = () => {
    $('devModal').classList.add('hidden')
    switchView('settings')
    renderShortcutSection()
  }

  $('btnAccept').onclick = () => {
    if (currentApprovalId) void postJSON('/approve', { id: currentApprovalId, accept: true })
    nextApproval()
  }
  $('btnRefuse').onclick = () => {
    if (currentApprovalId) void postJSON('/approve', { id: currentApprovalId, accept: false })
    nextApproval()
  }

  // envoi vers téléphone
  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  const stage = $('tiles')
  stage.onpointermove = (e) => {
    const b = stage.getBoundingClientRect()
    stage.style.setProperty('--mx', (((e.clientX - b.left) / b.width) * 2 - 1).toFixed(2))
    stage.style.setProperty('--my', (((e.clientY - b.top) / b.height) * 2 - 1).toFixed(2))
  }
  stage.onpointerleave = () => {
    stage.style.setProperty('--mx', '0')
    stage.style.setProperty('--my', '0')
  }
  $('btnFiles').onclick = () => fileInput.click()
  fileInput.onchange = () => {
    if (fileInput.files?.length) {
      flitTo($('btnFiles'))
      void sendFiles([...fileInput.files], [])
    }
    fileInput.value = ''
  }
  // dépôt : sur une tuile, vers cet appareil ; ailleurs, vers l'appareil choisi
  let overId: string | undefined
  const setOver = (id: string | undefined) => {
    if (id && id !== overId) void play('hover')
    overId = id
    for (const el of document.querySelectorAll<HTMLElement>('.tile[data-id]')) el.classList.toggle('over', el.dataset.id === id)
  }
  let dragDepth = 0
  window.addEventListener('dragenter', (e) => {
    e.preventDefault()
    if (!e.dataTransfer?.types.includes('Files')) return
    if (dragDepth++ === 0 && currentView !== 'home') switchView('home')
  })
  window.addEventListener('dragover', (e) => {
    e.preventDefault()
    if (!e.dataTransfer?.types.includes('Files')) return
    const tile = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('.tile[data-id]')
    const id = tile?.dataset.id ?? sendTarget() ?? activeDevices()[0]?.id
    if (id !== overId) setOver(id)
  })
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0) setOver(undefined)
  })
  window.addEventListener('drop', (e) => {
    e.preventDefault()
    dragDepth = 0
    const id = overId
    setOver(undefined)
    if (!e.dataTransfer?.files.length) return
    if (activeDevices().length === 0) return void openPairModal()
    if (id) sendChoice = id
    renderDevices()
    const folders = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter((x) => x?.isDirectory).map((x) => x!.name)
    flitTo({ x: e.clientX, y: e.clientY })
    void sendFiles([...e.dataTransfer.files], folders)
  })

  const ta = $('outText') as unknown as HTMLTextAreaElement
  const sendBtn = $('btnQueueText') as unknown as HTMLButtonElement
  ta.oninput = () => (sendBtn.disabled = !ta.value.trim())
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendBtn.click()
  }
  sendBtn.onclick = async () => {
    const text = ta.value.trim()
    const name = sendTargetName()
    if (!text || !name) return
    sendBtn.disabled = true
    flitTo(sendBtn)
    try {
      await postJSON('/outbox/text', { text, to: sendTarget() })
      ta.value = ''
      toast(t('toast.sentTo', { name }))
    } catch (e) {
      sendBtn.disabled = false
      toast(t('toast.notSent', { name }), (e as Error).message)
    }
    void refresh()
  }
  $('btnPushClip').onclick = async () => {
    const name = sendTargetName()
    if (!name) return
    try {
      const r = (await postJSON('/clipboard/push', { to: sendTarget() })) as { preview?: string }
      flitTo($('btnPushClip'))
      toast(t('toast.sentTo', { name }), r.preview)
      void refresh()
    } catch (e) {
      toast(t('toast.notSent', { name }), (e as Error).message)
    }
  }

  $('btnSaveSettings').onclick = async () => {
    try {
      await postJSON('/settings', {
        theme: ($('setTheme') as unknown as HTMLSelectElement).value,
        lang: ($('setLang') as unknown as HTMLSelectElement).value,
        deviceName: ($('setName') as unknown as HTMLInputElement).value,
        downloadDir: ($('setDir') as unknown as HTMLInputElement).value,
        maxFileMB: Number(($('setMax') as unknown as HTMLSelectElement).value),
        requireApproval: ($('setApproval') as unknown as HTMLInputElement).checked,
        // réglages Pro grisés : jamais renvoyés (le choix d'avant est gardé)
        ...(($('setClipboard') as unknown as HTMLInputElement).disabled
          ? {}
          : { clipboardAutoPush: ($('setClipboard') as unknown as HTMLInputElement).checked }),
        ...(($('setMonthFolders') as unknown as HTMLInputElement).disabled || $('setMonthRow').classList.contains('hidden')
          ? {}
          : { sortPhotosByMonth: ($('setMonthFolders') as unknown as HTMLInputElement).checked }),
        shortcutsEnabled: ($('setShortcuts') as unknown as HTMLInputElement).checked,
        autoUpdate: ($('setAutoUpdate') as unknown as HTMLInputElement).checked,
        sounds: ($('setSounds') as unknown as HTMLInputElement).checked,
        shellMenu: ($('setShellMenu') as unknown as HTMLInputElement).checked,
        clipHistoryEnabled: ($('setClipHistory') as unknown as HTMLInputElement).checked,
        clipHistoryMaxItems: Number(($('setClipMax') as unknown as HTMLSelectElement).value),
        clipHistoryMaxDays: Number(($('setClipDays') as unknown as HTMLSelectElement).value),
      })
      toast(t('set.saved'))
      void refresh()
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
  }
  ;($('shortcutDevice') as unknown as HTMLSelectElement).onchange = () => {
    currentDeviceId = ($('shortcutDevice') as unknown as HTMLSelectElement).value
    renderShortcutSection()
  }

  ;($('setTheme') as unknown as HTMLSelectElement).onchange = (e) => {
    applyTheme((e.target as HTMLSelectElement).value as 'system' | 'light' | 'dark')
  }
  // langue : bascule en direct ET persiste tout de suite (sinon renderAll/refresh
  // ré-alignent la langue sur state.config.lang et annulent le changement).
  ;($('setLang') as unknown as HTMLSelectElement).onchange = (e) => {
    const v = (e.target as HTMLSelectElement).value as 'auto' | 'fr' | 'en' | 'de'
    lang = resolveLang(v, langFrom(navigator.language))
    applyI18n(lang)
    if (state) {
      state.config.lang = v
      renderAll()
    }
    void postJSON('/settings', { lang: v }).catch(() => {})
  }
  $('btnResetPc').onclick = async () => {
    if (!confirm(t('reset.confirm'))) return
    try {
      await postJSON('/reset', {})
      toast(t('reset.done'), t('reset.doneHint'))
      void refresh()
    } catch (e) {
      toast(t('reset.failed'), (e as Error).message)
    }
  }

  const REPO = 'https://github.com/MrFrosas/flitdrop'
  const openIssue = (kind: 'bug' | 'idea') => {
    const title = kind === 'bug' ? t('help.issueBug') : t('help.issueIdea')
    const os = navigator.platform || ''
    const body = `\n\n---\n${t('help.version')} : v${state?.version ?? ''} · ${os}`
    void postJSON('/open-url', {
      url: `${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`,
    }).catch(() => toast(t('common.copyFailed')))
  }
  $('btnReportBug').onclick = () => openIssue('bug')
  $('btnSuggest').onclick = () => openIssue('idea')
  // les deux niveaux sont liés : le détaillé inclut la base, couper la base
  // coupe aussi le détaillé
  const basicBox = $('setBasicStats') as unknown as HTMLInputElement
  const fullBox = $('setTelemetry') as unknown as HTMLInputElement
  basicBox.onchange = () => {
    if (!basicBox.checked) fullBox.checked = false
  }
  fullBox.onchange = () => {
    if (fullBox.checked) basicBox.checked = true
  }
  $('btnSavePrivacy').onclick = async () => {
    const choice = fullBox.checked ? 'full' : basicBox.checked ? 'basic_only' : 'none'
    try {
      await chooseTelemetry(choice, 'settings')
      toast(t('help.savedPref'))
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
    void refresh()
  }
  // la carte ne disparaît et « Choix enregistré » ne s'affiche qu'une fois le
  // choix réellement enregistré ; sinon la question reste posée
  const answerCard = (choice: 'full' | 'basic_only') => async () => {
    try {
      await chooseTelemetry(choice, 'prompt')
      $('consentCard').classList.add('hidden')
      toast(t('consent.saved'))
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
    void refresh()
  }
  $('btnMacUpdate').onclick = () => void hostAction('openMacUpdate')
  $('btnMacUpdateLater').onclick = () => {
    macUpdateLater = macUpdateKey(state?.host?.macUpdate)
    renderHost()
  }
  $('btnLoginItems').onclick = () => void hostAction('openLoginItems')
  $('btnConsentYes').onclick = answerCard('full')
  $('btnConsentNo').onclick = answerCard('basic_only')
  for (const b of document.querySelectorAll<HTMLElement>('[data-privacy-link]')) b.onclick = openPrivacy

  const clipSearch = $('clipSearch') as unknown as HTMLInputElement
  clipSearch.oninput = () => {
    clipFilter = clipSearch.value
    renderClipHistory()
  }
  $('btnClipClear').onclick = async () => {
    await postJSON('/cliphistory/clear', {})
    toast(t('toast.histCleared'))
    void refresh()
  }

  initProUI()

  setInterval(() => {
    if (!document.hidden) renderDevices()
  }, 30_000)
}

/** App de bureau : envoi par le chemin du fichier, sans copie par la page ; un
 *  dossier part en .zip (preload.cjs). Dans un navigateur : envoi classique. */
interface HostBridge {
  share: (files: File[], to?: string) => Promise<number>
}
async function sendFiles(files: File[], folders: string[]) {
  const bridge = (window as unknown as { flitdropHost?: HostBridge }).flitdropHost
  const name = sendTargetName()
  if (bridge && name) {
    const n = await bridge.share(files, sendTarget()).catch(() => -1)
    if (n > 0) toast(t('toast.leaving', { name }), n === 1 ? files[0]?.name : t('notif.items', { n }))
    else if (n === 0 && state?.pro?.left === 0) toast(t('pro.limitToast'), tp(lang, 'pro.limitToastSub', files.length))
    else if (n === 0) toast(t('toast.nothingToSend'))
    if (n >= 0) return void refresh()
  }
  const plain = files.filter((f) => !folders.includes(f.name))
  if (plain.length < files.length) toast(t('toast.folderApp'))
  if (plain.length > 0) await uploadOutbox(plain)
}

async function uploadOutbox(files: File[]) {
  const bar = $('upBar')
  const fill = $('upProgress')
  bar.classList.remove('hidden')
  const fd = new FormData()
  for (const f of files) fd.append('file', f, f.name)
  await new Promise<void>((resolve) => {
    const xhr = new XMLHttpRequest()
    const to = sendTarget()
    xhr.open('POST', '/api/admin/outbox/file' + (to ? `?to=${encodeURIComponent(to)}` : ''))
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) fill.style.width = Math.round((e.loaded / e.total) * 100) + '%'
    }
    xhr.onload = () => {
      bar.classList.add('hidden')
      fill.style.width = '0%'
      if (xhr.status === 200) {
        // limite du jour (Flitdrop Pro, gratuit) : les premiers passent
        let refused = 0
        try {
          refused = Math.max(0, Number((JSON.parse(xhr.responseText) as { refused?: unknown }).refused) || 0)
        } catch {
          refused = 0
        }
        const accepted = files.length - refused
        if (accepted > 0) toast(t('toast.leaving', { name: sendTargetName() ?? '' }), accepted === 1 ? files[0]?.name : t('notif.items', { n: accepted }))
        if (refused > 0) toast(t('pro.limitToast'), tp(lang, 'pro.limitToastSub', refused))
      } else if (xhr.status === 402) {
        toast(t('pro.limitToast'), tp(lang, 'pro.limitToastSub', files.length))
      } else {
        toast(t('up.failed'), `code ${xhr.status}`)
      }
      void refresh()
      resolve()
    }
    xhr.onerror = () => {
      bar.classList.add('hidden')
      toast(t('up.failed'))
      resolve()
    }
    xhr.send(fd)
  })
}

// ---------- Flitdrop Pro ----------
// Tout passe par le serveur local (/api/admin/pro/*) : la page ne joint
// jamais internet et ne fabrique aucune adresse d'achat elle-même.

const proPlan = (): ProStateUI['plan'] => state?.pro?.plan ?? 'off'
/** prix affiché : celui de lancement quand il s'applique à cette installation */
const proPrice = (): string => state?.pro?.earlyPrice ?? state?.pro?.price ?? ''

const fmtDay = (iso?: string): string => {
  const d = iso ? new Date(iso) : null
  if (!d || Number.isNaN(d.getTime())) return ''
  try {
    return d.toLocaleDateString(lang, { day: 'numeric', month: 'long' })
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

// « J'ai déjà acheté » ouvert, et dernier message sous la restauration
let restoreOpen = false
let restoreMsg: { text: string; err: boolean; code?: string } | null = null
// message sous la carte d'attente du paiement
let claimStatus = ''
// vérification du paiement : une à la fois, toutes les 5 s, seulement carte
// d'attente visible et fenêtre visible (30 minutes au plus, compté par le PC)
let claimTimer: ReturnType<typeof setTimeout> | undefined
// invitations déjà signalées vues pendant ce chargement de la page
const proSeen = new Set<string>()

function renderProSection() {
  const pro = state?.pro
  const plan = proPlan()
  $('proSection').classList.toggle('hidden', plan === 'off')
  if (!pro || plan === 'off') return
  const status = $('proStatus')
  status.classList.toggle('ok', plan === 'pro')
  status.textContent =
    plan === 'pro'
      ? t('pro.status.pro')
      : plan === 'trial'
        ? tp(lang, 'pro.status.trial', pro.trialDaysLeft ?? 0)
        : t('pro.status.free', { used: pro.used ?? 0, limit: pro.limit ?? 30 })
  $('proOffer').classList.toggle('hidden', plan === 'pro')
  $('proFree').textContent = t('pro.free', { n: pro.limit ?? 30 })
  const early = $('proEarly')
  early.classList.toggle('hidden', !pro.earlyPrice || !pro.price)
  if (pro.earlyPrice && pro.price) early.textContent = t('pro.early', { early: pro.earlyPrice, price: pro.price, date: fmtDay(pro.earlyUntil) })
  const buy = $('btnProBuy') as unknown as HTMLButtonElement
  buy.textContent = t('pro.buy', { price: proPrice() })
  buy.disabled = !!pro.waiting
  renderRestore()
}

const RESTORE_ERRORS = new Set(['code', 'expired', 'nopurchase', 'email', 'busy', 'nochallenge', 'devices'])
const restoreErrText = (e: unknown): string =>
  e === 'offline' ? t('pro.err.offline') : t('pro.restore.err.' + (typeof e === 'string' && RESTORE_ERRORS.has(e) ? e : 'error'))

function renderRestore() {
  const email = state?.pro?.restoreEmail ?? null
  $('proRestore').classList.toggle('hidden', !restoreOpen && !email)
  $('proRestoreEmailRow').classList.toggle('hidden', !!email)
  $('proRestoreCodeRow').classList.toggle('hidden', !email)
  $('btnProRestoreBack').classList.toggle('hidden', !email)
  $('proRestoreHint').textContent = email ? t('pro.restore.sent', { email }) : t('pro.restore.hint')
  const msg = $('proRestoreMsg')
  msg.classList.toggle('hidden', !restoreMsg)
  msg.classList.toggle('err', !!restoreMsg?.err)
  msg.textContent = restoreMsg?.text ?? ''
  // achat utilisé sur trop d'ordinateurs : « Nous écrire » juste dessous
  $('btnProRestoreContact').classList.toggle('hidden', restoreMsg?.code !== 'devices')
}

/** « Nous écrire » : le PC ouvre la messagerie vers l'adresse du support. */
const proContact = () => void postJSON('/pro/contact', {}).catch(() => {})

/** Carte en haut de la fenêtre : limite du jour, fin d'essai, attente du
 *  paiement, merci. Jamais par-dessus l'écran d'accueil (sauf l'attente). */
function renderProCard() {
  const pro = state?.pro
  const kind = proPlan() === 'off' ? null : (pro?.card ?? null)
  const card = $('proCard')
  const welcomeOpen = !$('welcomeModal').classList.contains('hidden')
  const hidden = !kind || (welcomeOpen && kind !== 'waiting')
  card.classList.toggle('hidden', hidden)
  if (kind !== 'waiting') {
    clearTimeout(claimTimer)
    claimTimer = undefined
    claimStatus = ''
  }
  if (!kind || !pro || hidden) return
  card.classList.toggle('ok', kind === 'success')
  const actions = $('proCardActions')
  const links = $('proCardLinks')
  actions.innerHTML = ''
  links.innerHTML = ''
  const button = (label: string, buy: boolean, onclick: () => void) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = buy ? 'btn pro-buy' : 'btn'
    b.textContent = label
    b.onclick = onclick
    actions.appendChild(b)
  }
  const link = (label: string, onclick: () => void) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'consent-more'
    b.textContent = label
    b.onclick = onclick
    links.appendChild(b)
  }
  let title = ''
  let body = ''
  // « un seul paiement, prix final par Paddle » à côté de chaque bouton d'achat
  $('proCardOnce').classList.toggle('hidden', kind !== 'limit' && kind !== 'trial')
  if (kind === 'limit' || kind === 'trial') {
    title = kind === 'limit' ? t('pro.card.limit.title', { n: pro.limit ?? 30 }) : tp(lang, 'pro.card.trial.title', Math.max(1, pro.trialDaysLeft ?? 1))
    body =
      kind === 'limit'
        ? t('pro.card.limit.body', { price: proPrice() })
        : t(pro.legacy ? 'pro.card.trial.bodyLegacy' : 'pro.card.trial.body', { limit: pro.limit ?? 30, price: proPrice() })
    button(t('pro.buy', { price: proPrice() }), true, () => void proCheckout(kind))
    button(t('pro.later'), false, () => void proClose())
  } else if (kind === 'welcome') {
    // installation d'avant Flitdrop Pro : ce qui change, une fois
    title = t('pro.card.welcome.title')
    body = tp(lang, 'pro.card.welcome.body', Math.max(1, pro.trialDaysLeft ?? 1), { limit: pro.limit ?? 30, price: proPrice() })
    button(t('pro.card.used.ok'), true, () => void proClose())
  } else if (kind === 'waiting') {
    title = t('pro.card.wait.title')
    body = t('pro.card.wait.body')
    button(t('pro.card.wait.paid'), true, () => void proClaim(true))
    button(t('pro.card.wait.cancel'), false, () => void proCancel())
    link(t('pro.card.wait.reopen'), () => void postJSON('/pro/checkout', { reopen: true }).catch(() => {}))
    if (!claimStatus && pro.waiting && !pro.waiting.polling) claimStatus = t('pro.card.wait.stopped')
  } else if (kind === 'used') {
    // l'achat sert déjà sur 5 ordinateurs : le chemin est « J'ai déjà acheté »
    title = t('pro.card.used.title')
    body = t('pro.card.used.body')
    button(t('pro.restore'), true, () => {
      restoreOpen = true
      restoreMsg = null
      void proClose().then(() => {
        switchView('settings')
        $('proSection').scrollIntoView({ block: 'start' })
        ;($('proRestoreEmail') as unknown as HTMLInputElement).focus()
      })
    })
    button(t('pro.card.used.ok'), false, () => void proClose())
  } else if (kind === 'devices') {
    // trop d'ordinateurs ce mois-ci : le support s'en occupe, le plan ne change pas
    title = t('pro.card.devices.title')
    body = t('pro.card.devices.body')
    button(t('pro.contact'), true, proContact)
    button(t('pro.card.used.ok'), false, () => void proClose())
  } else {
    title = t('pro.card.ok.title')
    // jamais « tout est déjà actif » si l'envoi automatique est coupé
    body = t(state?.config.clipboardAutoPush ? 'pro.card.ok.body' : 'pro.card.ok.bodyClipOff')
    button(t('pro.card.ok.btn'), true, () => void proClose())
  }
  $('proCardTitle').textContent = title
  $('proCardBody').textContent = body
  const st = $('proCardStatus')
  st.textContent = kind === 'waiting' ? claimStatus : ''
  st.classList.toggle('hidden', kind !== 'waiting' || !claimStatus)
  noteProSeen()
  if (kind === 'waiting') pollClaim()
}

/** Invitation réellement vue (fenêtre visible) : signalée une fois au PC,
 *  qui la compte au plus une fois par jour. */
function noteProSeen() {
  const kind = state?.pro?.card
  if ((kind !== 'limit' && kind !== 'trial' && kind !== 'welcome') || document.visibilityState !== 'visible' || $('proCard').classList.contains('hidden')) return
  if (proSeen.has(kind)) return
  proSeen.add(kind)
  void postJSON('/pro/seen', { where: kind }).catch(() => proSeen.delete(kind))
}

/** Pendant que la carte d'attente est visible : le PC vérifie le paiement
 *  toutes les 5 s. Fenêtre cachée : rien ; reprise au retour. */
function pollClaim() {
  if (claimTimer !== undefined) return
  claimTimer = setTimeout(async () => {
    claimTimer = undefined
    const w = state?.pro?.waiting
    if (state?.pro?.card !== 'waiting' || !w?.polling) return
    if (document.hidden || $('proCard').classList.contains('hidden')) return
    const r = (await postJSON('/pro/claim', {}).catch(() => null)) as { status?: string } | null
    if (r?.status === 'unlocked' || r?.status === 'used' || r?.status === 'devices') return void refresh()
    if (r?.status === 'stopped') {
      claimStatus = t('pro.card.wait.stopped')
      if (state?.pro?.waiting) state.pro.waiting.polling = false
      return renderProCard()
    }
    if (state?.pro?.card === 'waiting') pollClaim()
  }, 5000)
}

async function proCheckout(where: 'limit' | 'trial' | 'settings') {
  claimStatus = ''
  try {
    await postJSON('/pro/checkout', { where })
  } catch (e) {
    toast((e as Error).message)
  }
  await refresh()
  $('proCard').scrollIntoView({ block: 'nearest' })
}

async function proClaim(manual: boolean) {
  const r = (await postJSON('/pro/claim', { manual }).catch(() => null)) as { status?: string } | null
  if (r?.status === 'unlocked' || r?.status === 'used' || r?.status === 'devices') return void refresh()
  claimStatus = !r || r.status === 'offline' ? t('pro.err.offline') : t('pro.card.wait.notYet')
  renderProCard()
}

async function proCancel() {
  await postJSON('/pro/cancel', {}).catch(() => {})
  void refresh()
}

async function proClose() {
  $('proCard').classList.add('hidden')
  await postJSON('/pro/close', {}).catch(() => {})
  void refresh()
}

function initProUI() {
  $('btnProBuy').onclick = () => void proCheckout('settings')
  $('btnProRestore').onclick = () => {
    restoreOpen = !restoreOpen
    restoreMsg = null
    renderRestore()
    if (restoreOpen) ($('proRestoreEmail') as unknown as HTMLInputElement).focus()
  }
  const send = async () => {
    const email = ($('proRestoreEmail') as unknown as HTMLInputElement).value.trim()
    const btn = $('btnProRestoreSend') as unknown as HTMLButtonElement
    btn.disabled = true
    const r = (await postJSON('/pro/restore/start', { email }).catch(() => ({ error: 'offline' }))) as { ok?: boolean; error?: string }
    btn.disabled = false
    restoreMsg = r.ok ? null : { text: restoreErrText(r.error), err: true }
    await refresh()
    if (r.ok) ($('proRestoreCode') as unknown as HTMLInputElement).focus()
  }
  $('btnProRestoreSend').onclick = () => void send()
  ;($('proRestoreEmail') as unknown as HTMLInputElement).onkeydown = (e) => {
    if (e.key === 'Enter') void send()
  }
  const verify = async () => {
    const code = ($('proRestoreCode') as unknown as HTMLInputElement).value
    const btn = $('btnProRestoreVerify') as unknown as HTMLButtonElement
    btn.disabled = true
    const r = (await postJSON('/pro/restore/verify', { code }).catch(() => ({ error: 'offline' }))) as { ok?: boolean; error?: string }
    btn.disabled = false
    if (r.ok) {
      restoreOpen = false
      restoreMsg = null
      ;($('proRestoreCode') as unknown as HTMLInputElement).value = ''
    } else restoreMsg = { text: restoreErrText(r.error), err: true, code: r.error }
    await refresh()
  }
  $('btnProRestoreVerify').onclick = () => void verify()
  $('btnProRestoreContact').onclick = proContact
  ;($('proRestoreCode') as unknown as HTMLInputElement).onkeydown = (e) => {
    if (e.key === 'Enter') void verify()
  }
  $('btnProRestoreBack').onclick = async () => {
    restoreMsg = null
    await postJSON('/pro/restore/reset', {}).catch(() => {})
    await refresh()
    ;($('proRestoreEmail') as unknown as HTMLInputElement).focus()
  }
  // retour sur la fenêtre : invitation à compter, attente du paiement à reprendre
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state) return
    noteProSeen()
    if (state.pro?.card === 'waiting') pollClaim()
  })
}

// ---------- démarrage ----------

function maybeWelcome() {
  // nouvelle installation (aucun réglage enregistré) dans l'app de bureau :
  // la question du lancement à l'ouverture de session, cochée par défaut,
  // n'est appliquée qu'au moment où la personne continue
  const autostartOffer = typeof state?.autostart === 'boolean' && state.config.autostartAsked === false
  if (localStorage.getItem('fd_onboard') === '1' && !autostartOffer) return
  $('welcomeModal').classList.remove('hidden')
  $('welcomeAutostart').classList.toggle('hidden', !autostartOffer)
  renderConsentCard()
  renderRate()
  // invitation Pro : jamais par-dessus l'accueil (reprise à sa fermeture)
  renderProCard()
  // la question n'est posée qu'une fois : déjà répondue, on ne la remontre pas
  const asked = state?.config.telemetryAsked === true
  $('welcomeConsent').classList.toggle('hidden', asked)
  // welcome_shown est un événement détaillé : sans accord il est ignoré par le
  // serveur, on le renvoie donc au moment où la personne dit oui.
  uiEvent('welcome_shown')
  noticeSeen()
  const answer = (choice: 'full' | 'basic_only') => async () => {
    try {
      await chooseTelemetry(choice, 'welcome')
    } catch (e) {
      // pas enregistré : la question reste affichée, on peut réessayer
      toast(t('set.saveFailed'), (e as Error).message)
      return
    }
    $('welcomeConsent').classList.add('hidden')
    $('welcomeConsentDone').classList.remove('hidden')
    if (choice === 'full') uiEvent('welcome_shown')
  }
  $('btnConsentYesW').onclick = answer('full')
  $('btnConsentNoW').onclick = answer('basic_only')
  const close = () => {
    localStorage.setItem('fd_onboard', '1')
    $('welcomeModal').classList.add('hidden')
    if (autostartOffer) {
      const enabled = ($('welcomeAutostartBox') as unknown as HTMLInputElement).checked
      if (state) state.config.autostartAsked = true
      void postJSON('/autostart', { enabled })
        .catch(() => {})
        .then(() => refresh())
    }
    // pas de réponse dans l'accueil : la carte reprend la question, une fois
    renderConsentCard()
    renderRate()
    renderProCard()
  }
  $('btnWelcome').onclick = () => {
    uiEvent('welcome_pair_clicked')
    close()
    void openPairModal()
  }
  $('btnWelcomeSkip').onclick = () => {
    uiEvent('welcome_skipped')
    close()
  }
}

// ---------- rapports d'erreur de la page ----------

/** Erreurs de cette page remontées au serveur local, qui les nettoie, les
 *  limite et ne les transmet qu'avec l'accord « statistiques détaillées ». */
function reportPageError(err: unknown) {
  const e = err as { name?: unknown; message?: unknown; stack?: unknown } | null
  const error = {
    type: typeof e?.name === 'string' ? e.name : 'Error',
    message: typeof e?.message === 'string' ? e.message : String(err ?? ''),
    stack: typeof e?.stack === 'string' ? e.stack : '',
  }
  void postJSON('/telemetry/event', { event: '$exception', error }).catch(() => {})
}
window.addEventListener('error', (ev) => reportPageError(ev.error ?? ev.message))
window.addEventListener('unhandledrejection', (ev) => reportPageError(ev.reason))

// OS hôte réel (transmis par l'app de bureau via ?os=, ou détecté dans le
// navigateur en dev). Sert de valeur par défaut pour le style « Automatique ».
let hostOs: 'mac' | 'win' | 'linux' = 'win'
function detectHostOs() {
  const param = new URLSearchParams(location.search).get('os')
  hostOs = param === 'mac' || param === 'linux' || param === 'win' ? param : /Mac/i.test(navigator.platform) ? 'mac' : /Linux/i.test(navigator.platform) ? 'linux' : 'win'
  document.documentElement.setAttribute('data-platform', hostOs)
}

detectHostOs()
applyI18n(lang)
initUI()
history.replaceState(null, '', location.pathname)
void refresh().then(() => {
  connectWS()
  maybeWelcome()
})
