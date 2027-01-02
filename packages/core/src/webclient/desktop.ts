import { secretKind, type SecretKind } from '../secrets.js'
import { looksLikeCode, search, type Doc, type Sort } from './search.js'
import { fileKind, isMute, isShot } from './files.js'
import { CLIP_STEPS, DAY_STEPS, load, sizeSteps, type Machine } from './gauge.js'
import { calm, fly, play, setMotion, setSounds } from './stage.js'
import { t as tr, sayMac, tp, rtf, fmtBytes, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { pairCodeState, firewallCheckDue, addVisibleMs, firewallStepKeys } from './onboarding.js'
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
  /** relié par l'application du téléphone, pas par la page web */
  app?: boolean
  /** gratuit : un appareil de chaque sorte, celui-ci attend */
  paused?: boolean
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
  /** Trouvé dans ce qui a été copié, pas dans les échanges. */
  clip?: ClipEntry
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
  secret?: SecretKind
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
    /** proposer la synchro du presse-papiers (une seule fois) */
    clipAsk?: boolean
    /** dossier choisi mais introuvable : les fichiers arrivent ailleurs */
    lostDir?: string
    clipHistoryEnabled: boolean
    clipHistoryMaxItems: number
    clipHistoryMaxDays: number
    clipMaskSecrets: boolean
    clipSkipSecrets: boolean
    theme: 'system' | 'light' | 'dark'
    skin: 'auto' | 'apple' | 'windows'
    lang: 'auto' | 'fr' | 'en' | 'de'
    shortcutsEnabled: boolean
    autoUpdate: boolean
    /** clic droit de l'Explorateur et du Finder ; absent hors app de bureau */
    shellMenu?: boolean
    /** ouvrir le dossier à l'arrivée ; absent hors app de bureau */
    openOnReceive?: boolean
    /** icône dans le Dock ; absent ailleurs que dans l'app du Mac */
    showInDock?: boolean
    sounds: boolean
    tips?: boolean
    clickSounds: boolean
    notifications: boolean
    motion: 'auto' | 'full' | 'reduced'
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
  /** petite carte de l'accueil : astuce du jour ou mot de l'équipe */
  note?: Note | null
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
  /** nombre de copies gardées, et numéro qui change avec elles */
  clipTotal?: number
  clipVersion?: number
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
  /** un appareil de chaque sorte en gratuit */
  oneOfEach?: boolean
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
/** Téléphone déjà relié dont on rouvre la page ; vide : ajout d'un appareil. */
let pairAgain = ''
let pairExpiresAt = 0
let pairPaired = false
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

// Gestes et durées comptés (usage.ts) : gardés ici, envoyés au serveur local par
// petits lots. Lui seul décide s'ils comptent (accord donné ou non).
const used: Record<string, number> = {}
const measured: Record<string, number> = {}
let usedLater = 0
function tellUse() {
  clearTimeout(usedLater)
  usedLater = 0
  const body = { n: { ...used }, m: { ...measured }, screen: [innerWidth, innerHeight] }
  for (const o of [used, measured]) for (const k of Object.keys(o)) delete o[k]
  if (state?.config.telemetryConsent) void postJSON('/telemetry/use', body).catch(() => {})
}
const laterUse = () => (usedLater ||= window.setTimeout(tellUse, 20_000))
function use(what: string) {
  used[what] = (used[what] ?? 0) + 1
  laterUse()
}
function measure(what: string, v: number) {
  measured[what] = Math.max(measured[what] ?? 0, Math.round(v))
  laterUse()
}

function toast(title: string, sub?: string, action?: { label: string; run: () => void }) {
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
  if (action) {
    const go = document.createElement('button')
    go.type = 'button'
    go.textContent = action.label
    go.onclick = () => (t.remove(), action.run())
    t.append(go)
  }
  $('toasts').appendChild(t)
  // le temps de lire, et de cliquer s'il y a quelque chose à annuler
  setTimeout(() => t.remove(), action ? 10_000 : 4200)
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

/** Change de section tout de suite. Le clic sur un onglet passe par `glideTo`,
 *  qui habille ce changement. */
function switchView(view: string) {
  currentView = view
  document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === view)
    b.setAttribute('aria-current', b.dataset.view === view ? 'page' : 'false')
  })
  for (const v of Object.keys(VIEW_KEYS)) $(`view-${v}`).classList.toggle('hidden', v !== view)
  if (view === 'activity') uiEvent('history_opened')
  use('view_' + view)
  if (view === 'settings') void loadMachine()
  if (view === 'clip') {
    renderClipHistory()
    measure('clip_items', state?.clipHistory.length ?? 0)
  }
  document.body.dataset.view = view
  placePill(true)
  // la page Appareils parle d'elle-même : pas de titre
  $('viewHead').classList.toggle('hidden', view === 'home')
  $('viewTitle').textContent = t(VIEW_KEYS[view] ?? 'nav.home')
  $('viewSub').classList.toggle('hidden', view !== 'settings')
  document.querySelector('.main')?.scrollTo({ top: 0 })
}

/** La pastille glisse sous l'onglet choisi : elle s'étire vers lui, puis se
 *  resserre (le bord de tête part avant le bord de queue). */
let pillX = -1
let pillW = 0
function placePill(move: boolean) {
  const pill = document.querySelector<HTMLElement>('.pill')
  const on = document.querySelector<HTMLElement>('.nav-btn.active')
  if (!pill || !on) return
  const x = on.offsetLeft
  const w = on.offsetWidth
  if (x === pillX && w === pillW) return
  const now = pill.getBoundingClientRect()
  const from = pillX < 0 ? x : now.left - (pill.parentElement?.getBoundingClientRect().left ?? 0)
  const fromW = now.width
  const first = pillX < 0
  pillX = x
  pillW = w
  for (const a of pill.getAnimations()) a.cancel()
  pill.style.transform = `translateX(${x}px)`
  pill.style.width = `${w}px`
  if (!move || first || calm() || !fromW) return
  const left = Math.min(from, x)
  const right = Math.max(from + fromW, x + w)
  const full = right - left
  const reach = Math.min(full, Math.max(fromW, w) + 46)
  const mid = x > from ? Math.min(x + w - reach, from + (x - from) * 0.7) : Math.max(x, from + (x - from) * 0.9)
  pill.animate(
    [
      { transform: `translateX(${from}px)`, width: `${fromW}px`, easing: 'cubic-bezier(0.4, 0, 0.7, 0.6)' },
      { transform: `translateX(${mid}px)`, width: `${reach}px`, offset: 0.36, easing: 'cubic-bezier(0.2, 0.9, 0.25, 1)' },
      { transform: `translateX(${x}px)`, width: `${w}px` },
    ],
    { duration: 440 },
  )
}

/** Passage d'une section à l'autre : l'ancienne s'efface, la pièce fond vers
 *  sa nouvelle teinte, la nouvelle arrive du côté où l'on va. Le système
 *  dessine une image de l'ancienne page : aucune liste n'est recalculée
 *  pendant le mouvement. */
function glideTo(view: string) {
  if (view === currentView) return
  const order = Object.keys(VIEW_KEYS)
  const root = document.documentElement
  root.style.setProperty('--dir', order.indexOf(view) > order.indexOf(currentView) ? '1' : '-1')
  const doc = document as Document & { startViewTransition?: (cb: () => void) => { finished: Promise<void>; ready: Promise<void> } }
  if (!doc.startViewTransition || document.hidden || calm()) return switchView(view)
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
  eye: svg('<path d="M3 12c2.400-4.300 5.400-6.500 9-6.500s6.600 2.200 9 6.500c-2.400 4.300-5.400 6.500-9 6.500S5.400 16.300 3 12z"/><circle cx="12" cy="12" r="2.800"/>'),
  more: svg('<path d="M5.5 12h.01M12 12h.01M18.5 12h.01" stroke-width="2.6"/>'),
  eyeOff: svg('<path d="M4 4l16 16M9.700 5.900A8.600 8.600 0 0 1 12 5.500c3.600 0 6.600 2.200 9 6.500a16 16 0 0 1-2.400 3.300M6.300 7.700A15.500 15.500 0 0 0 3 12c2.400 4.300 5.400 6.500 9 6.500 1.700 0 3.200-.5 4.600-1.400M10.100 10.100a2.800 2.800 0 0 0 3.900 3.900"/>'),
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

/** Téléphone relié dont la page n'est pas ouverte en ce moment. */
const canReopen = (d: DevicePub): boolean => !d.computer && !d.app && !d.paused && !isOnline(d)

// envois en cours vers un appareil : une barre sous son nom (une réception a
// déjà la sienne, dans sa ligne)
const tileBusy = new Map<string, { pct: number; until: ReturnType<typeof setTimeout> }>()
const tileOf = (id: string) => document.querySelector<HTMLElement>(`.tile[data-id="${CSS.escape(id)}"]`)
const rectOf = (el: Element | null | undefined): DOMRect | undefined => {
  const b = el?.getBoundingClientRect()
  return b && b.width > 0 ? b : undefined
}
const objRect = (id: string) => rectOf(tileOf(id)?.querySelector('.obj'))
function showBusy(id: string) {
  const el = tileOf(id)
  const b = tileBusy.get(id)
  if (!el) return
  el.classList.toggle('busy', !!b)
  if (b) el.style.setProperty('--p', String(b.pct))
  const st = el.querySelector('.st')
  const d = state?.devices.find((x) => x.id === id)
  if (st && d) st.textContent = b ? t('home.pct', { pct: Math.round(b.pct) }) : d.paused ? t('home.paused') : isOnline(d) ? t('radar.online') : rel(d.lastSeenAt)
}
function setBusy(id: string | undefined, bytes: number, size: number) {
  if (!id || !(size > 0)) return
  clearTimeout(tileBusy.get(id)?.until)
  tileBusy.set(id, { pct: Math.min(100, (bytes / size) * 100), until: setTimeout(() => endBusy(id, false), 15_000) })
  showBusy(id)
}
function replay(id: string, cls: string) {
  const el = tileOf(id)
  if (!el) return
  el.classList.remove(cls)
  void el.offsetWidth
  el.classList.add(cls)
}
/** `there` : c'est bien arrivé chez lui, une coche le dit. */
function endBusy(id: string | undefined, there: boolean) {
  if (!id) return
  const b = tileBusy.get(id)
  if (b) clearTimeout(b.until)
  tileBusy.delete(id)
  showBusy(id)
  if (there) replay(id, 'got')
}
const idByName = (name?: string) => activeDevices().find((d) => d.name === name)?.id

const artOf = (cls: string): HTMLImageElement => {
  const img = new Image()
  img.src = `/assets/art/f-${cls}.webp`
  return img
}
/** Ce qui s'envole pour un fichier : la photo elle-même, sinon l'objet 3D. */
function flyerOf(f: File): HTMLImageElement {
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(f.type) || f.size > 15e6) return artOf(fileKind(f.name).cls)
  const img = new Image()
  const url = URL.createObjectURL(f)
  img.className = 'pic'
  img.src = url
  img.onload = () => URL.revokeObjectURL(url)
  img.onerror = () => {
    URL.revokeObjectURL(url)
    img.onerror = null
    img.className = ''
    img.src = '/assets/art/f-photo.webp'
  }
  return img
}

/** Départ : ce qu'on envoie va du geste jusqu'à l'appareil choisi. */
function flitTo(from: HTMLElement | { x: number; y: number }, what: HTMLImageElement[]) {
  const tile = document.querySelector<HTMLElement>('.tile.on') ?? document.querySelector<HTMLElement>('.tile[data-id]')
  const id = tile?.dataset.id
  if (!id) return
  void play('send')
  const start = from instanceof HTMLElement ? rectOf(from) : new DOMRect(from.x - 1, from.y - 1, 2, 2)
  what.slice(0, 3).forEach((img, i) => fly(img, start, objRect(id), 26, i * 110, () => replay(id, 'hit')))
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
  const to = sendTarget() ?? (active.find((d) => !d.paused) ?? active[0]!).id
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
      pick.innerHTML = `<span class="obj">${art}<i class="tick" aria-hidden="true"></i></span>`
      const b = document.createElement('b')
      b.textContent = name
      const st = document.createElement('span')
      st.className = 'st'
      pick.append(b, st)
      pick.onclick = () => {
        // en pause (gratuit) : ce qui le réveille, c'est Pro
        if (state?.devices.find((x) => x.id === id)?.paused) return void proCheckout('settings')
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
    // ajouter : la dernière place de la rangée, le seul bouton d'ajout
    const plus = document.createElement('div')
    plus.className = 'tile add'
    plus.style.setProperty('--i', String(box.children.length))
    plus.innerHTML = `<button type="button" class="pick"><span class="obj">${ICON.plus}</span><b></b><span class="st"></span></button>`
    plus.querySelector('b')!.textContent = t('home.add')
    const pb = plus.querySelector('button')!
    pb.setAttribute('aria-label', t('header.add'))
    pb.onclick = () => void openPairModal()
    box.append(plus)
  }
  for (const el of box.querySelectorAll<HTMLElement>('.tile[data-id]')) {
    const id = el.dataset.id!
    const d = active.find((x) => x.id === id)
    el.classList.toggle('on', id === to)
    el.querySelector('.pick')?.setAttribute('aria-checked', String(id === to))
    el.classList.toggle('online', !!d && !d.paused && isOnline(d))
    el.classList.toggle('paused', d?.paused === true)
    if (d) showBusy(id)
  }
  // rien encore reçu de ce téléphone : la ligne d'aide dit le premier geste
  // page fermée sur le téléphone choisi : un code pour la rouvrir, à la place
  // de la ligne d'aide
  const lost = active.find((d) => d.id === to && canReopen(d))
  const re = $('homeReopen')
  re.classList.toggle('hidden', !lost)
  $('homeHint').classList.toggle('hidden', !!lost)
  if (lost) {
    re.lastElementChild!.textContent = t('home.reopen', { name: lost.name })
    re.onclick = () => void openPairModal(lost)
  }
  $('homeHint').textContent = t(state.config.firstTransferDone === false && activePhones().length > 0 ? 'guide.title' : 'home.hint')
}

/** Famille d'un fichier d'après son extension : vignette et filtres. */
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
  use(historyId && !reveal && OPEN_DIRECTLY.test(name) ? 'open_file' : 'reveal_file')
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
function receivedThumb(historyId: string | undefined, name: string, fallback: HTMLElement, big = false): HTMLElement {
  if (!historyId || !THUMBNAIL.test(name)) return fallback
  const img = document.createElement('img')
  img.className = 'hthumb'
  img.alt = ''
  img.loading = 'lazy'
  img.decoding = 'async'
  img.src = `/api/admin/thumb/${encodeURIComponent(historyId)}${big ? '?s=480' : ''}`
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
let histQuery = ''

// ce que la recherche lit d'un élément : gardé tant que l'élément existe, refait
// quand le titre d'une vidéo YouTube arrive
const docs = new WeakMap<object, { doc: Doc; title: string }>()
const KIND_SORTS: Record<string, Sort[]> = { photo: ['photo'], video: ['video'], audio: ['sound'], pdf: ['pdf', 'doc'], doc: ['doc'], sheet: ['sheet', 'doc'], zip: ['archive'], app: ['app'] }
const CLIP_SORTS: Record<string, Sort[]> = { youtube: ['youtube', 'video', 'link'], link: ['link'], image: ['photo', 'link'], email: ['email', 'text'], color: ['color'], code: ['code', 'text'], text: ['text'] }
function searchDoc(of: object, kind: 'file' | 'image' | 'text', text: string, rest: Omit<Doc, 'text' | 'sorts'>): Doc {
  const video = kind === 'text' ? youtubeId(text) : undefined
  const secret = kind === 'text' ? hides(text) : null
  const title = secret ? t('secret.' + secret) : video ? (titleNow.get(video) ?? '') : ''
  const hit = docs.get(of)
  if (hit && hit.title === title) return hit.doc
  const sorts = kind === 'file' ? [...(KIND_SORTS[fileKind(text).cls] ?? []), ...(isShot(text) ? (['shot'] as const) : [])] : kind === 'image' ? (['photo', 'shot'] as const) : (CLIP_SORTS[classifyClip(text).kind] ?? [])
  const doc: Doc = { ...rest, text: secret ? title : title ? `${text} ${title}` : text, sorts }
  docs.set(of, { doc, title })
  return doc
}
/** « phone » ou « computer », d'après le nom de l'appareil ; « here » : ici. */
const placeOf = (name: string | undefined): Doc['place'] => {
  if (!name) return 'here'
  return state?.devices.find((d) => d.name === name)?.computer ? 'computer' : 'phone'
}
const histDoc = (e: HistEntry): Doc =>
  searchDoc(e, e.kind === 'file' ? 'file' : 'text', (e.kind === 'file' ? e.name : e.preview) ?? '', { ts: e.ts, dir: e.dir, device: e.deviceName, size: e.kind === 'file' ? e.size : undefined, place: placeOf(e.deviceName), copied: e.kind === 'clip' })
const clipDoc = (c: ClipEntry): Doc => {
  const from = c.source === 'pc' ? undefined : c.source
  return searchDoc(c, c.kind, c.text, { ts: c.ts, device: from, place: placeOf(from), copied: true })
}

// L'état ne porte que les dernières copies : tout le reste est demandé une fois,
// quand une recherche ou la page Presse-papiers en a besoin.
let clipAll: { version: number; items: ClipEntry[] } | null = null
let clipLoading = false
function allClips(): ClipEntry[] {
  if (!state) return []
  if ((state.clipTotal ?? 0) <= state.clipHistory.length) return state.clipHistory
  if (clipAll && clipAll.version === state.clipVersion) return clipAll.items
  if (!clipLoading) {
    clipLoading = true
    void api<{ version: number; items: ClipEntry[] }>('/cliphistory')
      .then((r) => {
        clipAll = r
        clipLoading = false
        // l'état est peut-être plus ancien que la réponse : on se fie à elle
        if (state) state.clipVersion = r.version
        if (currentView === 'clip') renderClipHistory()
        else if (histQuery) renderHistory()
      })
      .catch(() => (clipLoading = false))
  }
  // en attendant : la liste d'avant, avec les nouvelles copies en tête
  if (!clipAll) return state.clipHistory
  const fresh = new Set(state.clipHistory.map((c) => c.id))
  return [...state.clipHistory, ...clipAll.items.filter((c) => !fresh.has(c.id))]
}

/** Les échanges, puis ce qui a été copié sans être déjà dans les échanges. */
function everything(all: HistEntry[]): HistEntry[] {
  const seen = new Set(all.filter((e) => e.kind !== 'file').map((e) => (e.preview ?? '').slice(0, 150)))
  const copied = allClips()
    .filter((c) => c.kind === 'image' || !seen.has(c.text.slice(0, 150)))
    .map((c): HistEntry => ({ id: 'clip-' + c.id, ts: c.ts, dir: 'in', kind: 'clip', preview: c.text.slice(0, 160), deviceName: c.source === 'pc' ? undefined : c.source, status: 'ok', clip: c }))
  return [...all, ...copied]
}
const docOf = (e: HistEntry): Doc => (e.clip ? clipDoc(e.clip) : histDoc(e))
type Group = 'media' | 'files' | 'texts'
const histGroup = (e: HistEntry): Group => (e.clip?.kind === 'image' ? 'media' : e.kind !== 'file' ? 'texts' : /^(photo|video)$/.test(fileKind(e.name ?? '').cls) ? 'media' : 'files')

// Galerie ou liste : un choix pour les photos et vidéos, un pour le reste.
const looks: Record<'media' | 'other', 'grid' | 'list'> = { media: 'grid', other: 'list' }
for (const k of ['media', 'other'] as const) {
  const kept = localStorage.getItem('look.' + k)
  if (kept === 'grid' || kept === 'list') looks[k] = kept
}
const lookKey = (): 'media' | 'other' => (histFilter === 'media' ? 'media' : 'other')

// Forme de chaque photo (largeur / hauteur), apprise au premier affichage :
// la galerie garde sa place dès le départ, rien ne saute.
const RATIOS = 'photo.ratios'
const ratios = new Map<string, number>()
try {
  for (const [k, v] of JSON.parse(localStorage.getItem(RATIOS) ?? '[]') as [string, number][]) if (v > 0.1 && v < 10) ratios.set(k, v)
} catch {
  // jamais bloquant
}
let ratiosLater = 0
function learnRatio(id: string, v: number) {
  ratios.delete(id)
  ratios.set(id, Math.round(v * 1000) / 1000)
  clearTimeout(ratiosLater)
  ratiosLater = window.setTimeout(() => localStorage.setItem(RATIOS, JSON.stringify([...ratios].slice(-600))), 500)
}

/** Nom montré : « Photo » plutôt que « IMG_4821.HEIC » ; le vrai nom reste au
 *  survol et dans la recherche. */
function shownName(name: string): string {
  if (!name) return t('hist.file')
  if (isShot(name)) return t('hist.shot')
  return isMute(name) ? t(fileKind(name).cls === 'video' ? 'hist.video' : 'hist.photo') : name
}

function dayLabel(ts: string): string {
  const d = new Date(ts)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000)
  if (days <= 0) return t('hist.today')
  if (days === 1) return t('hist.yesterday')
  return d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) })
}

/** Ce qu'une erreur veut dire, en clair ; une raison inconnue est montrée telle quelle. */
function histStatus(e: HistEntry): { text: string; bad: boolean } | null {
  if (e.status === 'progress') return { text: e.error === 'waiting' ? t('hist.waiting', { name: e.deviceName ?? '' }) : t('hist.inProgress'), bad: false }
  if (e.status !== 'error') return null
  const key = 'err.' + (e.error ?? '')
  const known = t(key)
  return { text: known !== key ? known : e.error || t('err.internal'), bad: e.error !== 'paused' }
}

const LOOK_ICON = {
  list: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.500 5h9M7.500 10h9M7.500 15h9" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linecap="round"/><path d="M3.700 5h.01M3.700 10h.01M3.700 15h.01" fill="none" stroke="currentColor" stroke-width="2.400" stroke-linecap="round"/></svg>',
  grid: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.600" aria-hidden="true"><rect x="3" y="3.500" width="8" height="6" rx="1.800"/><rect x="13.500" y="3.500" width="3.500" height="6" rx="1.500"/><rect x="3" y="12" width="3.500" height="5" rx="1.500"/><rect x="9" y="12" width="8" height="5" rx="1.800"/></svg>',
}

// ce qui reste à montrer, ajouté quand on arrive en bas
let histMore: (() => void) | null = null
let histKey = ''
let histDone = 0
function renderHistory() {
  if (!state) return
  // rien de neuf : la page reste telle quelle (images, défilement)
  const asked = [lang, histFilter, histQuery, looks.media, looks.other, new Date().toDateString()].join('|')
  const key = `${asked}|${histQuery ? `${state.clipVersion}|${clipAll?.version}` : state.clipHistory.length > 0}|${state.history.map((e) => `${e.id}${e.status}${e.error ?? ''}${e.deviceName ?? ''}`).join()}`
  if (key === histKey) return
  const again = histKey.startsWith(asked + '|') ? histDone : 0
  histKey = key
  const all = state.history
  const began = performance.now()
  const q = histQuery.trim()
  const found = q ? search(q, everything(all), docOf) : null
  if (found) measure('search_ms', performance.now() - began)
  // rien échangé, mais des choses copiées : la recherche sert déjà
  const nothing = all.length === 0 && !found
  $('histEmpty').classList.toggle('hidden', !nothing)
  $('histSearchBox').classList.toggle('hidden', all.length === 0 && state.clipHistory.length === 0)
  const filters = $('histFilters')
  filters.parentElement!.classList.toggle('hidden', nothing)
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
      use('filter')
      renderHistory()
    }
    filters.append(b)
  }
  const grid = looks[lookKey()] === 'grid'
  const sides = $('histLook')
  sides.innerHTML = ''
  for (const k of ['grid', 'list'] as const) {
    const b = iconButton(LOOK_ICON[k], t(k === 'grid' ? 'hist.asGrid' : 'hist.asList'), () => {
      looks[lookKey()] = k
      localStorage.setItem('look.' + lookKey(), k)
      use(k === 'grid' ? 'show_grid' : 'show_list')
      renderHistory()
    })
    b.setAttribute('aria-pressed', String((k === 'grid') === grid))
    sides.append(b)
  }
  const shown = (found ? found.items : all).filter((e) => histFilter === 'all' || histGroup(e) === histFilter)
  $('histNear').classList.toggle('hidden', !found || found.exact || shown.length === 0)
  $('histNoMatch').classList.toggle('hidden', nothing || shown.length > 0)
  $('histNoMatchText').textContent = found ? t('hist.noResult', { q: q.slice(0, 60) }) : t('hist.noMatch')
  const box = $('historyList')
  box.innerHTML = ''
  let day = ''
  let list: HTMLUListElement | null = null
  // trié par taille : les jours n'y veulent plus rien dire
  const byDay = found?.order !== 'biggest'
  histDone = 0
  histMore = () => {
    for (const e of shown.slice(histDone, histDone + 90)) {
      const label = byDay ? dayLabel(e.ts) : ''
      if (label !== day || !list) {
        day = label
        list = document.createElement('ul')
        list.className = grid ? 'wall' : 'hist'
        if (label) {
          const h = document.createElement('h3')
          h.className = 'day'
          h.textContent = label
          box.append(h)
        }
        box.append(list)
      }
      list.append(grid ? historyTile(e) : historyRow(e))
    }
    histDone += 90
    if (histDone >= shown.length) histMore = null
  }
  // arrivée d'un fichier : autant de lignes qu'avant
  do histMore()
  while (histDone < again && histDone < shown.length)
}

/** D'où vient l'élément, sa taille, l'heure. */
function histFacts(e: HistEntry): string {
  const who = e.clip && !e.deviceName ? t('clip.copiedHere') : e.deviceName ? t(e.dir === 'in' ? 'hist.from' : 'hist.to', { name: e.deviceName }) : ''
  const time = new Date(e.ts).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
  const kind = e.kind === 'file' ? [fileKind(e.name ?? '').cls === 'app' ? t('hist.program') : '', fmtSize(e.size ?? 0)].filter(Boolean).join(' · ') : ''
  return [who, kind, time].filter(Boolean).join(' · ')
}
const canLook = (e: HistEntry) => e.clip?.kind === 'image' || (e.dir === 'in' && e.kind === 'file' && e.status === 'ok')
const openLink = (url: string) => {
  use('clip_open')
  void postJSON('/open-url', { url: url.trim() }).catch((err) => toast((err as Error).message))
}

/** Galerie : une photo garde sa forme, le reste tient dans une carte de la
 *  même hauteur. Un clic agrandit, ouvre le lien ou recopie le texte. */
function historyTile(e: HistEntry): HTMLLIElement {
  const li = document.createElement('li')
  li.dataset.id = e.id
  const fname = e.name ?? ''
  const preview = e.clip?.kind === 'text' ? e.clip.text : (e.preview ?? '')
  const link = e.kind !== 'file' && e.clip?.kind !== 'image' && isLink(preview)
  const kind = fileKind(fname).cls
  const secret = e.kind === 'file' ? null : e.clip ? hidesClip(e.clip) : hides(preview)
  const pic = e.clip?.image?.thumb ?? (canLook(e) && THUMBNAIL.test(fname) ? `/api/admin/thumb/${encodeURIComponent(e.id)}?s=480` : undefined)
  const video = link ? youtubeId(preview) : undefined
  const st = histStatus(e)
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'tile-in'
  b.title = [fname, histFacts(e), st?.text].filter(Boolean).join('\n')
  const name = document.createElement('b')
  name.textContent = e.kind === 'file' ? shownName(fname) : e.clip?.kind === 'image' ? t('clip.kind.image') : link ? domainOf(preview) : secret ? DOTS : preview.slice(0, 400)
  const sub = document.createElement('small')
  sub.textContent = st ? st.text : [secret ? t('secret.' + secret) : '', histFacts(e)].filter(Boolean).join(' · ')
  if (st?.bad) sub.className = 'bad'
  const cap = document.createElement('span')
  cap.className = 'cap'
  const card = () => {
    li.className = 'note' + (e.kind !== 'file' && !link && !secret && e.clip?.kind !== 'image' ? ' said' : '')
    li.style.removeProperty('--r')
    cap.replaceChildren(name, sub)
    b.replaceChildren(e.kind === 'file' ? fileBadge(fname) : e.clip?.kind === 'image' ? typeBadge('photo') : typeBadge(secret ? 'key' : link ? 'link' : 'text'), cap)
  }
  const src = pic ?? (video ? `https://i.ytimg.com/vi/${video}/mqdefault.jpg` : undefined)
  if (src) {
    li.className = 'shot'
    const known = e.clip?.image ? e.clip.image.w / Math.max(1, e.clip.image.h) : video ? 16 / 9 : ratios.get(e.id)
    const shape = (v: number) => li.style.setProperty('--r', String(Math.max(0.5, Math.min(3, v))))
    shape(known ?? (kind === 'video' ? 16 / 9 : 3 / 4))
    const img = document.createElement('img')
    img.alt = name.textContent
    img.loading = 'lazy'
    img.decoding = 'async'
    img.onload = () => {
      li.classList.add('in')
      if (known !== undefined || !img.naturalHeight) return
      const v = img.naturalWidth / img.naturalHeight
      learnRatio(e.id, v)
      shape(v)
    }
    img.onerror = card
    img.src = src
    cap.append(name, sub)
    b.append(img, cap)
    if (kind === 'video' || video) {
      const play = document.createElement('span')
      play.className = 'play'
      play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.500 6.300v11.400a.8.8 0 0 0 1.200.7l9.300-5.700a.8.8 0 0 0 0-1.400L9.700 5.600a.8.8 0 0 0-1.200.7z" fill="currentColor"/></svg>'
      b.append(play)
    }
  } else card()
  if (video)
    void youtubeTitle(video).then((title) => {
      if (title) name.textContent = title
    })
  const look = canLook(e)
  const acts = document.createElement('span')
  acts.className = 'acts'
  if (look) {
    li.dataset.look = '1'
    li.onpointerenter = () => markRow(li)
    b.onclick = () => void openLook(e.id)
    if (!e.clip) acts.append(revealButton(e.id, fname))
  } else if (link) b.onclick = () => openLink(preview)
  else if (e.clip) b.onclick = () => copyClip(e.clip!.id)
  else if (e.kind !== 'file' && preview.length < 160) b.onclick = () => void copy(preview)
  else b.disabled = true
  if (secret) acts.append(eyeFor(name, preview))
  if (e.clip) acts.append(iconButton(ICON.copy, t('clip.copy'), () => copyClip(e.clip!.id)))
  else if (e.kind !== 'file' && preview && preview.length < 160) acts.append(iconButton(ICON.copy, t('clip.copy'), () => void copy(preview)))
  li.append(b)
  if (acts.childElementCount) li.append(acts)
  return li
}

// ---------- mots de passe, clés et codes : masqués, un oeil pour les voir ----------

const DOTS = '••••••••••'
/** Ce que ce texte cache, si l'option est activée ; null : rien à masquer. */
const hides = (text: string): SecretKind | null => (state?.config.clipMaskSecrets === false ? null : secretKind(text))
const hidesClip = (c: ClipEntry): SecretKind | null => (state?.config.clipMaskSecrets === false ? null : (c.secret ?? null))
/** Montre le texte 15 secondes dans `el`, puis le masque de nouveau. */
function eyeFor(el: HTMLElement, text: string): HTMLButtonElement {
  let timer = 0
  const shut = () => {
    clearTimeout(timer)
    timer = 0
    el.textContent = DOTS
    eye.innerHTML = ICON.eye
    label(t('secret.show'))
  }
  const eye = iconButton(ICON.eye, t('secret.show'), () => {
    if (timer) return shut()
    el.textContent = text.slice(0, 600)
    eye.innerHTML = ICON.eyeOff
    label(t('secret.hide'))
    timer = window.setTimeout(shut, 15_000)
  })
  const label = (x: string) => {
    eye.title = x
    eye.setAttribute('aria-label', x)
  }
  el.textContent = DOTS
  el.classList.add('dots')
  return eye
}

function historyRow(e: HistEntry): HTMLLIElement {
  const li = document.createElement('li')
  li.dataset.id = e.id
  const fname = e.name ?? ''
  const preview = e.preview ?? ''
  const link = e.kind !== 'file' && isLink(preview)
  const secret = e.kind === 'file' ? null : e.clip ? hidesClip(e.clip) : hides(preview)
  const main = document.createElement('div')
  main.className = 'hmain'
  const name = document.createElement('div')
  name.className = 'hname' + (e.kind === 'file' || link ? '' : ' soft')
  name.textContent = e.kind === 'file' ? shownName(fname) : e.clip?.kind === 'image' ? t('clip.kind.image') : link ? domainOf(preview) : preview || t('hist.text')
  const sub = document.createElement('div')
  sub.className = 'hsub'
  sub.textContent = [secret ? t('secret.' + secret) : '', histFacts(e)].filter(Boolean).join(' · ')
  if (e.kind === 'file') name.title = fname
  const st = histStatus(e)
  if (st) {
    const s = document.createElement('span')
    if (st.bad) s.className = 'bad'
    s.textContent = ` · ${st.text}`
    sub.append(s)
  }
  main.append(name, sub)
  let badge = e.kind === 'file' ? fileBadge(fname) : typeBadge(secret ? 'key' : link ? 'link' : 'text')
  if (e.status === 'error') {
    // le type reste visible, l'alerte posée dans le coin
    const both = document.createElement('span')
    both.className = 'ftw'
    both.append(badge, typeBadge('alert'))
    badge = both
  }
  if (e.dir === 'in' && e.kind === 'file' && e.status === 'ok') {
    // fichier reçu : la ligne l'ouvre, le bouton dossier le montre
    li.dataset.look = '1'
    li.onpointerenter = () => markRow(li)
    li.append(receivedOpener(e.id, fname, receivedThumb(e.id, fname, badge, true), main), iconButton(ICON.eye, t('look.title'), () => void openLook(e.id)), revealButton(e.id, fname))
    return li
  }
  const video = link ? youtubeId(preview) : undefined
  if (video) {
    badge = youtubeThumb(video)
    void youtubeTitle(video).then((title) => {
      if (title) name.textContent = title
    })
  }
  const thumb = e.clip?.image?.thumb
  if (thumb) {
    const img = document.createElement('img')
    img.className = 'hthumb'
    img.alt = ''
    img.src = thumb
    badge = img
  }
  li.append(badge, main)
  if (canLook(e)) {
    li.dataset.look = '1'
    li.onpointerenter = () => markRow(li)
    li.append(iconButton(ICON.eye, t('look.title'), () => void openLook(e.id)))
  }
  if (link) li.append(iconButton(ICON.open, t('clip.open'), () => openLink(preview)))
  // aperçu de 160 caractères : proposé à la copie seulement s'il est entier
  // (trouvé dans ce qui a été copié : l'élément complet est recopié)
  if (secret) li.append(eyeFor(name, preview))
  const clip = e.clip
  if (clip) li.append(iconButton(ICON.copy, t('clip.copy'), () => copyClip(clip.id)))
  else if (e.kind !== 'file' && preview && preview.length < 160) li.append(iconButton(ICON.copy, t('clip.copy'), () => void copy(preview)))
  return li
}

// ---------- vidéos YouTube : vignette et titre ----------

const youtubeId = (text: string): string | undefined =>
  /^https?:\/\/(?:www\.|m\.|music\.)?(?:youtube\.com\/(?:watch\?[^ ]*v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/i.exec(text.trim())?.[1]
function youtubeThumb(id: string): HTMLImageElement {
  const img = document.createElement('img')
  img.className = 'hthumb wide'
  img.alt = ''
  img.loading = 'lazy'
  img.src = `https://i.ytimg.com/vi/${id}/mqdefault.jpg`
  img.onerror = () => img.replaceWith(typeBadge('link'))
  return img
}
const titles = new Map<string, Promise<string>>()
const titleNow = new Map<string, string>()
function youtubeTitle(id: string): Promise<string> {
  let p = titles.get(id)
  if (!p) {
    p = api<{ title?: string }>(`/youtube/${id}`).then((r) => (titleNow.set(id, r.title ?? ''), r.title ?? '')).catch(() => '')
    titles.set(id, p)
  }
  return p
}

// ---------- aperçu (barre d'espace) ----------

// ligne visée : celle sous la souris, ou celle choisie aux flèches
let lookId: string | null = null
const lookRows = () => [...document.querySelectorAll<HTMLElement>('#historyList li[data-look]')]
function markRow(li: HTMLElement | undefined, scroll = false) {
  if (!li) return
  lookId = li.dataset.id ?? null
  for (const r of document.querySelectorAll('#historyList li.at')) r.classList.remove('at')
  if (!scroll) return
  li.classList.add('at')
  li.scrollIntoView({ block: 'nearest' })
}
const lookOpen = () => !$('look').classList.contains('hidden')
function closeLook() {
  $('look').classList.add('hidden')
  // vidéo et son s'arrêtent, le fichier est rendu au système
  $('look').innerHTML = ''
  window.focus()
}
/** Mac : le Coup d'œil du système. Windows et Linux : une grande fenêtre à
 *  part. Dans un navigateur : la même page, par-dessus celle-ci. */
async function openLook(id: string) {
  lookId = id
  let r: { view: string }
  try {
    r = (await postJSON('/preview', { id })) as unknown as typeof r
  } catch {
    return toast(t('toast.fileGone'))
  }
  if (r.view === 'system' || r.view === 'window') return
  const page = document.createElement('iframe')
  page.title = t('look.title')
  page.src = `/app/viewer.html?id=${encodeURIComponent(id)}&os=${hostOs}`
  page.onload = () => page.contentWindow?.focus()
  $('look').replaceChildren(page)
  $('look').classList.remove('hidden')
}
window.addEventListener('message', (e) => {
  if (e.origin === location.origin && e.data === 'flitdrop-viewer-close') closeLook()
})
/** Espace, flèches et Échap dans l'historique, comme dans le Finder. */
function lookKeys(e: KeyboardEvent): boolean {
  if (e.metaKey || e.ctrlKey || e.altKey) return false
  if (lookOpen() && (e.key === 'Escape' || e.key === ' ')) {
    closeLook()
    return true
  }
  if (currentView !== 'activity' || document.querySelector('.modal:not(.hidden), .welcome:not(.hidden)')) return false
  if (/^(input|textarea|select)$/i.test((e.target as HTMLElement).tagName ?? '')) return false
  const rows = lookRows()
  const at = rows.findIndex((x) => x.dataset.id === lookId)
  if (e.key === ' ') {
    if (at < 0) return false
    void openLook(lookId!)
    return true
  }
  const wall = !!document.querySelector('#historyList .wall')
  const step = { ArrowDown: 1, ArrowUp: -1, ...(wall ? { ArrowRight: 1, ArrowLeft: -1 } : {}) }[e.key]
  if (!step || rows.length === 0) return false
  let to = rows[Math.max(0, Math.min(rows.length - 1, at + step))]
  // galerie : haut et bas vont à la photo la plus proche de la rangée voisine
  if (wall && at >= 0 && /Down|Up/.test(e.key)) {
    const mid = (x: HTMLElement) => x.offsetLeft + x.offsetWidth / 2
    const from = rows[at]!
    const y = rows.map((x) => x.getBoundingClientRect().top)
    const line = (step > 0 ? y.slice(at) : y.slice(0, at).reverse()).find((v) => Math.abs(v - y[at]!) > 20)
    if (line === undefined) return true
    to = rows.filter((_, i) => Math.abs(y[i]! - line) < 20).sort((a, b) => Math.abs(mid(a) - mid(from)) - Math.abs(mid(b) - mid(from)))[0]
  }
  markRow(to, true)
  return true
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
  const active = activeDevices().filter((d) => !d.paused)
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
    const preview = item.preview ?? ''
    const secret = item.kind === 'text' ? hides(preview) : null
    const icon = item.kind === 'text' ? typeBadge(secret ? 'key' : isLink(preview) ? 'link' : 'text') : fileBadge(item.name ?? '')
    const main = document.createElement('div')
    main.className = 'hmain'
    const name = document.createElement('div')
    name.className = 'hname'
    name.textContent = item.kind === 'text' ? (secret ? DOTS : preview || t('hist.text')) : (item.name ?? t('hist.file'))
    const sub = document.createElement('div')
    sub.className = 'hsub'
    const picked = Object.keys(item.downloads).length > 0
    const target = outboxTargetLabel(item)
    sub.textContent = [item.kind === 'file' ? fmtSize(item.size ?? 0) : secret ? t('secret.' + secret) : t(isLink(preview) ? 'clip.kind.link' : 'hist.text'), target, picked ? t('outbox.downloaded') : t('outbox.waiting'), rel(item.createdAt)]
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

/** Un champ où l'on est en train d'écrire n'est jamais réécrit. */
const fill = (id: string, v: string) => {
  const el = $(id) as unknown as HTMLInputElement
  if (document.activeElement !== el) el.value = v
}

/** Animations : au choix, sinon réduites si le système le demande ou si
 *  l'ordinateur est peu puissant. */
function applyMotion(choice: State['config']['motion'] | undefined) {
  const nav = navigator as Navigator & { deviceMemory?: number }
  const weak = (nav.hardwareConcurrency || 8) <= 2 || (nav.deviceMemory ?? 8) <= 2
  const reduced = choice === 'reduced' || (choice !== 'full' && (weak || matchMedia('(prefers-reduced-motion: reduce)').matches))
  setMotion(!reduced)
  if (reduced) document.documentElement.dataset.motion = 'reduced'
  else delete document.documentElement.dataset.motion
}

function renderSettings() {
  if (!state) return
  ;($('setTheme') as unknown as HTMLSelectElement).value = state.config.theme
  ;($('setLang') as unknown as HTMLSelectElement).value = state.config.lang
  fill('setName', state.config.deviceName)
  fill('setDir', state.config.downloadDir)
  renderMachine()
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
    // réglage réservé à Pro : la ligne mène à la fiche, pas dans le vide
    row.onclick = rowLocked ? () => void proCheckout('settings') : null
  }
  ;($('setShortcuts') as unknown as HTMLInputElement).checked = state.config.shortcutsEnabled
  ;($('setAutoUpdate') as unknown as HTMLInputElement).checked = state.config.autoUpdate
  $('setShellMenuRow').classList.toggle('hidden', typeof state.config.shellMenu !== 'boolean' || hostOs === 'linux')
  for (const [id, v] of [['setOpenRecv', state.config.openOnReceive], ['setDock', state.config.showInDock]] as const) {
    $(id + 'Row').classList.toggle('hidden', typeof v !== 'boolean')
    ;($(id) as unknown as HTMLInputElement).checked = v === true
  }
  ;($('setSounds') as unknown as HTMLInputElement).checked = state.config.sounds
  ;($('setTips') as unknown as HTMLInputElement).checked = state.config.tips !== false
  ;($('setClicks') as unknown as HTMLInputElement).checked = state.config.clickSounds
  ;($('setNotifs') as unknown as HTMLInputElement).checked = state.config.notifications !== false
  ;($('setMotion') as unknown as HTMLSelectElement).value = state.config.motion ?? 'auto'
  setSounds(state.config.sounds, state.config.clickSounds)
  applyMotion(state.config.motion)
  ;($('setShellMenu') as unknown as HTMLInputElement).checked = state.config.shellMenu !== false
  $('setShellMenuHint').textContent = t(hostOs === 'mac' ? 'set.shellMenuMac' : 'set.shellMenuWin')
  $('setClipboardRow').querySelector('small')!.textContent = clipLocked ? t('pro.only') : t('set.clipboardHint')
  ;($('setClipHistory') as unknown as HTMLInputElement).checked = state.config.clipHistoryEnabled
  ;($('setClipMask') as unknown as HTMLInputElement).checked = state.config.clipMaskSecrets !== false
  ;($('setClipSkip') as unknown as HTMLInputElement).checked = state.config.clipSkipSecrets === true
  ;($('setBasicStats') as unknown as HTMLInputElement).checked = state.config.basicStats || state.config.telemetryConsent
  ;($('setTelemetry') as unknown as HTMLInputElement).checked = state.config.telemetryConsent
  // réglage du système : seulement dans l'app de bureau
  const autostart = state.autostart
  $('setAutostartRow').classList.toggle('hidden', typeof autostart !== 'boolean')
  ;($('setAutostart') as unknown as HTMLInputElement).checked = autostart === true
  renderShortcutSection()
}

// ---------- ce que l'ordinateur supporte ----------

interface MachineInfo extends Machine {
  folder: { path: string; standard: string; home: string }
  canPick: boolean
}
let machine: MachineInfo | null = null
async function loadMachine() {
  machine = await api<MachineInfo>('/machine').catch(() => machine)
  renderMachine()
}
/** « Téléchargements › Flitdrop » plutôt que « C:\Users\… ». */
function friendlyPath(dir: string): string {
  const home = machine?.folder.home ?? ''
  const inside = home && dir.toLowerCase().startsWith(home.toLowerCase()) ? dir.slice(home.length) : dir
  const parts = inside.split(/[\\/]+/).filter(Boolean)
  // long chemin : le début (le disque) et la fin suffisent, tout est au survol
  if (parts.length > 4) parts.splice(1, parts.length - 3, '…')
  return parts
    .map((x) => (inside !== dir && /^(Downloads|Desktop|Documents|Pictures)$/.test(x) ? t('dir.' + x) : x))
    .join(' › ')
}
const sliderOf = (id: string) => $(id) as unknown as HTMLInputElement
function slide(el: HTMLInputElement) {
  const max = Number(el.max) || 1
  // le milieu du bouton, pas son bord
  el.style.setProperty('--at', `calc(${Number(el.value) / max} * (100% - 24px) + 12px)`)
}
let sizes: number[] = []
const sizeLabel = (mb: number) => (mb < 1024 ? t('sz.mb', { n: mb }) : t('sz.gb', { n: mb / 1024 }))
const nearest = (list: number[], v: number) => list.reduce((best, x, i) => (Math.abs(x - v) < Math.abs(list[best]! - v) ? i : best), 0)
function showSize() {
  const el = sliderOf('setMax')
  $('maxValue').textContent = sizeLabel(sizes[Number(el.value)] ?? 4096)
  slide(el)
}
function showClipLoad() {
  if (!state) return
  const el = sliderOf('setClipMax')
  const n = CLIP_STEPS[Number(el.value)] ?? 200
  $('clipValue').textContent = n.toLocaleString(lang)
  slide(el)
  if (!machine) return void ($('clipLoad').textContent = '')
  const l = load(n, state.config.clipHistoryMaxDays, machine)
  $('clipKeep').dataset.level = l.level
  // la place prise, toujours ; un mot de plus seulement si c'est beaucoup pour
  // CET ordinateur (mémoire, processeur, place libre)
  const parts: (string | HTMLElement)[] = [t('load.disk', { size: fmtSize(l.bytes) })]
  if (l.level !== 'light') {
    const word = document.createElement('b')
    word.textContent = t('load.' + l.level)
    parts.push(' · ', word)
  }
  $('clipLoad').replaceChildren(...parts)
}
function renderMachine() {
  if (!state) return
  const c = state.config
  const held = document.activeElement
  // dossier
  const free = machine?.disk ? t('dir.free', { size: fmtSize(machine.disk.free) }) : ''
  $('dirPath').textContent = [friendlyPath(c.downloadDir), free].filter(Boolean).join(' · ')
  $('dirPath').title = c.downloadDir
  // sans app de bureau (ligne de commande) : pas de sélecteur, le chemin se tape
  $('btnDirPick').classList.toggle('hidden', !machine?.canPick)
  $('setDir').classList.toggle('hidden', !machine || machine.canPick)
  $('dirLost').classList.toggle('hidden', !c.lostDir)
  if (c.lostDir) $('dirLostText').textContent = t('dir.lost', { dir: friendlyPath(c.lostDir) })
  // taille maximale
  sizes = sizeSteps(machine?.disk ?? null, c.maxFileMB)
  const max = sliderOf('setMax')
  max.max = String(sizes.length - 1)
  if (held !== max) max.value = String(nearest(sizes, c.maxFileMB))
  showSize()
  // presse-papiers
  const items = sliderOf('setClipMax')
  if (held !== items) items.value = String(nearest(CLIP_STEPS, c.clipHistoryMaxItems))
  for (const id of ['clipKeep', 'clipErase', 'clipMaskRow']) $(id).classList.toggle('hidden', !c.clipHistoryEnabled)
  const days = $('setClipDays')
  days.innerHTML = ''
  for (const d of DAY_STEPS) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'chip' + (d === c.clipHistoryMaxDays ? ' on' : '')
    b.setAttribute('role', 'radio')
    b.setAttribute('aria-checked', String(d === c.clipHistoryMaxDays))
    b.textContent = t(d === 1 ? 'opt.h24' : 'opt.d' + d)
    b.onclick = () => {
      c.clipHistoryMaxDays = d
      renderMachine()
      void postJSON('/settings', { clipHistoryMaxDays: d }).then(() => saved(days)).catch((e) => toast(t('set.saveFailed'), (e as Error).message))
    }
    days.append(b)
  }
  showClipLoad()
}

// ---------- démonstrations animées ----------

const CURSOR = '<svg class="s-cur" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 2.500v13l3.500-3.100 2.300 5 2.200-1-2.300-4.900 4.700-.4z" fill="#fff" stroke="#0d1b3e" stroke-width="1.200" stroke-linejoin="round"/></svg>'
/** Scène du clic droit, ou du copier-coller, avec les vrais appareils. */
function demoScene(kind: string): string {
  const safe = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)
  const to = activeDevices().find((d) => kind !== 'clip' || d.computer) ?? activeDevices()[0]
  const mine = hostOs === 'mac' ? 'mac' : hostOs === 'linux' ? 'linux' : 'windows'
  const art = to ? lookOf(to) : 'ios'
  const name = safe((to?.name ?? 'iPhone').slice(0, 14))
  if (kind === 'clip') {
    const mod = (x: string) => (x === 'mac' ? '⌘' : 'Ctrl')
    return `<div class="s-dev from"><img src="/assets/art/${mine}.webp" alt=""></div><div class="s-dev to"><img src="/assets/art/${art}.webp" alt="">${name}</div><img class="s-note" src="/assets/art/f-text.webp" alt=""><span class="s-key c">${mod(mine)} C</span><span class="s-key v">${mod(art)} V</span>`
  }
  const first = hostOs === 'mac' ? t('demo.quick') : 'Flitdrop'
  return `<div class="s-file"><img src="/assets/art/f-photo.webp" alt="">Photo.jpg</div><img class="s-go" src="/assets/art/f-photo.webp" alt=""><div class="s-menu one"><span class="dim"></span><span class="hot"><img src="/assets/icon.svg" alt="">${first}<i>›</i></span><span class="dim"></span></div><div class="s-menu two"><span class="hot"><img src="/assets/art/${art}.webp" alt="">${name}</span><span class="dim"></span></div>${CURSOR}`
}
let demoOf: HTMLElement | null = null
function closeDemo() {
  demoOf?.setAttribute('aria-expanded', 'false')
  demoOf = null
  $('demo').classList.add('hidden')
  // plus rien ne tourne une fois fermée
  $('demo').innerHTML = ''
}
function openDemo(b: HTMLElement) {
  if (demoOf === b) return
  closeDemo()
  demoOf = b
  use('help_seen')
  b.setAttribute('aria-expanded', 'true')
  const kind = b.dataset.demo!
  const box = $('demo')
  box.innerHTML = `<div class="scene" data-demo-run="${kind}">${demoScene(kind)}</div><p></p>`
  box.querySelector('p')!.textContent = t(kind === 'clip' ? 'demo.clip' : hostOs === 'mac' ? 'demo.menuMac' : 'demo.menuWin')
  box.classList.remove('hidden')
  const r = b.getBoundingClientRect()
  const [w, h] = [box.offsetWidth, box.offsetHeight]
  box.style.left = `${Math.max(12, Math.min(innerWidth - w - 12, r.left + r.width / 2 - w / 2))}px`
  box.style.top = `${r.bottom + h + 16 < innerHeight ? r.bottom + 8 : Math.max(12, r.top - h - 8)}px`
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
  const yt = youtubeId(t)
  if (yt) return { kind: 'youtube', label: tr(lang, 'clip.kind.youtube'), domain: 'youtube.com', thumb: `https://i.ytimg.com/vi/${yt}/mqdefault.jpg` }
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
  if (looksLikeCode(t)) return { kind: 'code', label: tr(lang, 'clip.kind.code') }
  return { kind: 'text', label: tr(lang, 'clip.kind.text') }
}

const copyClip = (id: string) =>
  void postJSON(`/cliphistory/${id}/copy`, {})
    .then(() => (use('clip_copy'), void play('copy'), toast(t('common.copied'))))
    .catch(() => toast(t('common.copyFailed')))

let clipFilter = ''
type ClipGroup = 'all' | 'links' | 'images' | 'texts' | 'secrets'
let clipKindWanted: ClipGroup = 'all'
const clipGroup = (c: ClipEntry): ClipGroup => {
  if (c.kind === 'image') return 'images'
  if (c.secret) return 'secrets'
  return classifyClip(c.text).domain ? 'links' : 'texts'
}
// liste ou galerie, pour les images et pour le reste : mêmes choix qu'Historique
const clipLook = (): 'media' | 'other' => (clipKindWanted === 'images' ? 'media' : 'other')
const undoClip = {
  get label() {
    return t('common.undo')
  },
  run: () =>
    void postJSON('/cliphistory/restore', {})
      .then((r) => {
        use('clip_undo')
        if (!(r as { restored?: number }).restored) toast(t('clip.undoLate'))
      })
      .catch((e) => toast((e as Error).message))
      .then(refresh),
}
let clipMore: (() => void) | null = null
let clipKey = ''
let clipDone = 0
/** Tout ce qui a été copié, du plus récent au plus ancien, jour par jour : l'ordre
 *  de lecture est toujours l'ordre des copies. */
function renderClipHistory() {
  if (!state) return
  // page cachée : rien à préparer, elle se dessine quand on y vient
  if (currentView !== 'clip') return void (clipKey = '')
  const asked = [lang, clipFilter, clipKindWanted, looks.media, looks.other, new Date().toDateString(), state.config.clipMaskSecrets].join('|')
  const key = `${asked}|${state.clipVersion}|${state.clipHistory.length}|${clipAll?.version}|${state.config.clipHistoryEnabled}|${proPlan()}|${sendTargetName()}`
  if (key === clipKey) return
  const again = clipKey.startsWith(asked + '|') ? clipDone : 0
  clipKey = key
  const enabled = state.config.clipHistoryEnabled
  const every = allClips()
  const q = clipFilter.trim()
  const match = q ? search(q, every, clipDoc) : null
  // filtres : seulement ceux qui ont quelque chose à montrer
  const present = new Set(every.map(clipGroup))
  const offered = (['all', 'links', 'images', 'texts', 'secrets'] as const).filter((f) => f === 'all' || present.has(f))
  if (!offered.includes(clipKindWanted)) clipKindWanted = 'all'
  const box = $('clipFilters')
  box.parentElement!.classList.toggle('hidden', !enabled || every.length === 0)
  box.replaceChildren(
    ...offered.map((f) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'chip' + (f === clipKindWanted ? ' on' : '')
      b.setAttribute('role', 'radio')
      b.setAttribute('aria-checked', String(f === clipKindWanted))
      b.textContent = t('clip.f.' + f)
      b.onclick = () => {
        clipKindWanted = f
        use('filter')
        renderClipHistory()
      }
      return b
    })
  )
  const grid = looks[clipLook()] === 'grid'
  $('clipLook').replaceChildren(
    ...(['grid', 'list'] as const).map((k) => {
      const b = iconButton(LOOK_ICON[k], t(k === 'grid' ? 'hist.asGrid' : 'hist.asList'), () => {
        looks[clipLook()] = k
        localStorage.setItem('look.' + clipLook(), k)
        use(k === 'grid' ? 'show_grid' : 'show_list')
        renderClipHistory()
      })
      b.setAttribute('aria-pressed', String((k === 'grid') === grid))
      return b
    })
  )
  const items = (match ? match.items : every).filter((c) => clipKindWanted === 'all' || clipGroup(c) === clipKindWanted)
  $('clipNear').classList.toggle('hidden', !match || match.exact || items.length === 0)
  $('clipDisabled').classList.toggle('hidden', enabled)
  $('clipEmpty').classList.toggle('hidden', !enabled || every.length > 0 || !!match)
  $('clipNoMatch').classList.toggle('hidden', !enabled || items.length > 0 || (!match && every.length === 0))
  $('clipNoMatchText').textContent = match ? t('hist.noResult', { q: q.slice(0, 60) }) : t('hist.noMatch')
  ;($('btnClipClear') as unknown as HTMLButtonElement).classList.toggle('hidden', every.length === 0)
  // version gratuite : les 20 derniers textes, le reste est gardé
  const hint = $('clipFreeHint')
  const limited = enabled && proPlan() === 'free' && (state.clipHidden ?? 0) > 0
  hint.classList.toggle('hidden', !limited)
  if (limited) hint.textContent = t('clip.freeLimit', { n: 20 })
  const out = $('clipList')
  out.innerHTML = ''
  const byDay = match?.order !== 'biggest'
  let day = ''
  let list: HTMLUListElement | null = null
  clipDone = 0
  clipMore = () => {
    for (const c of items.slice(clipDone, clipDone + 60)) {
      const label = byDay ? dayLabel(c.ts) : ''
      if (label !== day || !list) {
        day = label
        list = document.createElement('ul')
        list.className = grid ? 'wall' : 'hist'
        if (label) {
          const h = document.createElement('h3')
          h.className = 'day'
          h.textContent = label
          out.append(h)
        }
        out.append(list)
      }
      list.append(grid ? clipTile(c) : clipRow(c))
    }
    clipDone += 60
    if (clipDone >= items.length) clipMore = null
  }
  do clipMore()
  while (clipDone < again && clipDone < items.length)
}

/** Envoyer, retirer : les mêmes gestes en liste et en galerie. */
function clipActions(c: ClipEntry): HTMLButtonElement[] {
  const out: HTMLButtonElement[] = []
  const name = sendTargetName()
  if (name)
    out.push(
      iconButton(ICON.up, t('menu.sendTo', { name }), () =>
        void postJSON(`/cliphistory/${c.id}/tophone`, { to: sendTarget() })
          .then(() => (use('clip_send'), toast(t('toast.sentTo', { name }))))
          .catch((err) => toast((err as Error).message))
      )
    )
  out.push(
    iconButton(ICON.close, t('common.remove'), () =>
      void postJSON(`/cliphistory/${c.id}/remove`, {})
        .then(() => toast(t('clip.removed'), undefined, undoClip))
        .then(refresh)
    )
  )
  return out
}

const clipAsHist = (c: ClipEntry): HistEntry => ({ id: 'clip-' + c.id, ts: c.ts, dir: 'in', kind: 'clip', preview: c.text.slice(0, 600), deviceName: c.source === 'pc' ? undefined : c.source, status: 'ok', clip: c })
function clipTile(c: ClipEntry): HTMLLIElement {
  const li = historyTile(clipAsHist(c))
  let acts = li.querySelector('.acts')
  if (!acts) li.append((acts = Object.assign(document.createElement('span'), { className: 'acts' })))
  acts.append(...clipActions(c))
  return li
}

/** Une copie : un clic la remet dans le presse-papiers. */
function clipRow(c: ClipEntry): HTMLLIElement {
  const li = document.createElement('li')
  li.dataset.id = 'clip-' + c.id
  const image = c.kind === 'image' && !!c.image
  const kind: ClipKind = image ? { kind: 'image', label: t('clip.kind.image') } : classifyClip(c.text)
  const secret = hidesClip(c)
  const main = document.createElement('div')
  main.className = 'hmain'
  const name = document.createElement('div')
  name.className = 'hname' + (image || kind.domain ? '' : ' soft') + (kind.kind === 'code' && !secret ? ' code' : '')
  name.textContent = image ? t('clip.kind.image') : kind.domain ? kind.domain : c.text.trim().slice(0, 400)
  const sub = document.createElement('div')
  sub.className = 'hsub'
  const time = new Date(c.ts).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
  const facts = [
    time,
    secret ? t('secret.' + secret) : image ? `${c.image!.w} × ${c.image!.h}` : kind.domain ? c.text.trim().replace(/^https?:\/\/(?:www\.)?/i, '').slice(0, 160) : kind.kind === 'text' ? '' : kind.label,
    c.source === 'pc' ? '' : t('hist.from', { name: c.source }),
  ]
  sub.textContent = facts.filter(Boolean).join(' · ')
  main.append(name, sub)
  let badge: HTMLElement
  const video = kind.kind === 'youtube' ? youtubeId(c.text) : undefined
  if (image) {
    const img = document.createElement('img')
    img.className = 'hthumb'
    img.alt = ''
    img.loading = 'lazy'
    img.src = c.image!.thumb
    badge = img
  } else if (video) {
    badge = youtubeThumb(video)
    void youtubeTitle(video).then((title) => {
      if (title) name.textContent = title
    })
  } else if (kind.kind === 'color') {
    badge = document.createElement('span')
    badge.className = 'swatch'
    badge.style.background = c.text.trim()
  } else badge = typeBadge(secret ? 'key' : kind.domain ? 'link' : 'text')
  const eye = secret ? eyeFor(name, c.text) : null
  const b = document.createElement('button')
  b.type = 'button'
  b.className = 'hopen'
  b.title = t('clip.copy')
  b.append(badge, main)
  b.onclick = () => copyClip(c.id)
  li.append(b)
  if (eye) li.append(eye)
  if (image) {
    li.dataset.look = '1'
    li.onpointerenter = () => markRow(li)
    li.append(iconButton(ICON.eye, t('look.title'), () => void openLook('clip-' + c.id)))
  }
  if (kind.domain) li.append(iconButton(ICON.open, t('clip.open'), () => openLink(c.text)))
  li.append(iconButton(ICON.copy, t('clip.copy'), () => copyClip(c.id)), ...clipActions(c))
  return li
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
    placePill(false)
  }
  applyTheme(state.config.theme)
  $('pcNameHead').textContent = state.config.deviceName
  $('netInfo').textContent = `${state.ips[0] ?? '127.0.0.1'}:${state.config.port}`
  $('versionTag').textContent = 'v' + state.version
  renderDevices()
  renderHistory()
  $('viewTitle').textContent = t(VIEW_KEYS[currentView] ?? 'nav.home')
  renderOutbox()
  renderClipHistory()
  renderSettings()
  renderHost()
  renderProSection()
  renderProCard()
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

// ---------- astuce du jour, mot de l'équipe ----------

type Note = { type: 'tip'; id: string; tip: 'panel' | 'peek' | 'menu' | 'clip' | 'find' | 'folder' } | { type: 'news'; id: string; title: string; body: string; label?: string; do?: 'feedback' | 'pro' | 'link' }
const TIP_ART = { panel: 'devices-s', peek: 'f-photo', menu: 'f-doc', clip: 'clipboard-s', find: 'clock-s', folder: 'f-zip' }
const OTHER_CARDS = ['consentCard', 'rateCard', 'proCard', 'fwCard', 'macUpdateCard', 'clipAskCard']
/** Une seule carte à la fois, sur l'accueil, et toujours la moins pressée. */
function renderNote() {
  const n = state?.note
  const busy = OTHER_CARDS.some((id) => !$(id).classList.contains('hidden')) || !$('welcomeModal').classList.contains('hidden')
  $('noteCard').classList.toggle('hidden', !n || busy)
  if (!n || busy) return
  const mac = hostOs === 'mac'
  const tip = n.type === 'tip' ? n.tip : null
  ;($('noteArt') as HTMLImageElement).src = tip ? `/assets/art/${TIP_ART[tip]}.webp` : '/assets/icon.svg'
  $('noteTitle').textContent = n.type === 'news' ? n.title : t(`tip.${n.tip}.title`)
  $('noteBody').textContent = n.type === 'news' ? n.body : t(`tip.${n.tip}.body${(n.tip === 'panel' || n.tip === 'menu') && mac ? 'Mac' : ''}`)
  const label = n.type === 'news' ? n.label : t(tip === 'folder' ? 'tip.turnOn' : 'tip.show')
  const go = $('btnNoteGo')
  go.textContent = label ?? ''
  go.classList.toggle('hidden', !label)
  // le clic droit et le copier-coller se montrent en dessin animé
  if (tip === 'menu' || tip === 'clip') go.dataset.demo = tip
  else delete go.dataset.demo
}
const noteDone = (go: boolean) => {
  const n = state?.note
  if (!n) return
  closeDemo()
  $('noteCard').classList.add('hidden')
  state!.note = null
  void postJSON('/note', { id: n.id, go }).catch(() => {})
}
function initNote() {
  $('btnNoteOk').onclick = () => noteDone(false)
  $('btnNoteOff').onclick = () => {
    noteDone(false)
    void postJSON('/settings', { tips: false }).then(() => toast(t('tip.offDone')))
  }
  $('btnNoteGo').onclick = (e) => {
    const n = state?.note
    if (!n) return
    if (n.type === 'news') {
      noteDone(true)
      if (n.do === 'feedback') void postJSON('/feedback', {}).catch(() => {})
      else if (n.do === 'pro') void proCheckout('settings')
      return
    }
    if (n.tip === 'menu' || n.tip === 'clip') {
      e.stopPropagation()
      return openDemo($('btnNoteGo'))
    }
    noteDone(true)
    if (n.tip === 'panel') void postJSON('/host/action', { action: 'openPanel' }).catch(() => {})
    else if (n.tip === 'folder') void postJSON('/settings', { openOnReceive: true }).then(() => (toast(t('tip.onDone')), refresh()))
    else {
      switchView('activity')
      const last = state?.history.find((x) => canLook(x))
      if (n.tip === 'peek' && last) void openLook(last.id)
      else if (n.tip === 'find') ($('histSearch') as unknown as HTMLInputElement).focus()
    }
  }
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
  // une seule demande à la fois
  $('clipAskCard').classList.toggle('hidden', !state.config.clipAsk || ['consentCard', 'rateCard', 'proCard', 'fwCard', 'macUpdateCard'].some((id) => !$(id).classList.contains('hidden')))
  renderNote()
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

/** Une seule question, posée quand Flitdrop vient de rendre service (premier
 *  transfert réussi), jamais à l'accueil. Carte discrète, pas de fenêtre. */
function renderConsentCard() {
  const welcomePending = localStorage.getItem('fd_onboard') !== '1' || !$('welcomeModal').classList.contains('hidden')
  $('consentCard').classList.toggle('hidden', !state || state.config.telemetryAsked || state.config.firstTransferDone !== true || welcomePending)
  // annonce déjà lue à l'accueil : pas répétée ici, sauf dans le détail
  if (state?.config.basicNoticeShown && !noticePosted) $('consentBasic').classList.toggle('hidden', $('consentMore').classList.contains('hidden'))
  noticeSeen()
}

/** Les statistiques de base ne partent qu'une fois leur annonce (carte ou
 *  accueil) réellement affichée, fenêtre visible : on le signale au serveur
 *  local, une seule fois. Fenêtre cachée (lancement à l'ouverture de session),
 *  on attend qu'elle apparaisse. */
/** réellement à l'écran : ni caché, ni dans une autre section */
const seen = (id: string) => $(id).getClientRects().length > 0
let noticePosted = false
function noticeSeen() {
  if (noticePosted || !state || state.config.basicNoticeShown || document.visibilityState !== 'visible') return
  if (!seen('consentCard') && !seen('welcomeNote')) return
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
  const box = $('feedBox')
  const list = $('feedList')
  const moved = ['tiles', 'sendBar', 'homeHint'].map($)
  const before = box.classList.contains('hidden') ? moved[1]!.getBoundingClientRect().top : undefined
  box.classList.remove('hidden')
  list.prepend(li)
  // la première ligne fait remonter la page : elle glisse au lieu de sauter
  const dy = before === undefined ? 0 : before - moved[1]!.getBoundingClientRect().top
  if (dy && !calm()) for (const el of moved) el.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { duration: 480, easing: 'cubic-bezier(0.3, 0, 0.1, 1)' })
  while (list.children.length > 6) list.lastChild?.remove()
  return li
}

function feedTransferStart(d: { id: string; name: string; size: number; deviceName: string }) {
  const li = feedCardBase()
  // la même ligne qu'à l'arrivée : rien ne saute quand le fichier est là
  const icon = fileBadge(d.name)
  const text = document.createElement('div')
  text.className = 'ftexts'
  const name = document.createElement('div')
  name.className = 'fname'
  name.textContent = d.name
  const sub = document.createElement('div')
  sub.className = 'fsub'
  sub.textContent = t('feed.receiving', { name: d.deviceName })
  const bar = document.createElement('div')
  bar.className = 'fbar'
  const fill = document.createElement('span')
  bar.appendChild(fill)
  text.append(name, sub, bar)
  const row = document.createElement('div')
  row.className = 'frow'
  row.append(icon, text)
  li.append(row)
  progressCards.set(d.id, { li, bar: fill, sub, meter: new SpeedMeter() })
  // le fichier sort de l'appareil et vient prendre sa place dans la ligne. La
  // place se lit après les lignes du même lot, qui la décalent.
  const from = idByName(d.deviceName)
  if (currentView !== 'home' || !from) return
  const rank = $('feedList').querySelectorAll('.coming').length
  li.classList.add('coming', 'flown')
  setTimeout(() => fly(artOf(fileKind(d.name).cls), objRect(from), rectOf(icon), 48, 0, () => li.classList.remove('coming')), 60 + Math.min(rank, 5) * 130)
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
  const eye = hides(d.text) ? eyeFor(txt, d.text) : null
  const btn = document.createElement('button')
  btn.className = 'hbtn'
  btn.textContent = t('feed.copyAgain')
  btn.onclick = () => void copy(d.text)
  li.append(head, sub, txt, btn)
  if (eye) {
    const both = document.createElement('div')
    both.className = 'fhide'
    btn.replaceWith(both)
    both.append(btn, eye)
  }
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
          // ferme seule et l'appareil apparaît dans la pièce
          clearTimeout(pairTimer)
          for (const id of ['addKind', 'pairScan', 'pairCopy', 'pairFw']) $(id).classList.add('hidden')
          const st = $('pairState')
          st.classList.add('ok')
          st.textContent = t('pair.connected')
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
        }
        void refresh().then(() => {
          if (!pid || currentView !== 'home') return
          // la fenêtre d'ajout s'efface d'abord, puis l'appareil éclot
          setTimeout(() => replay(pid, 'got'), (data as { computer?: boolean }).computer ? 500 : 1900)
        })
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
        void play('receive')
        feedTransferDone(data as { id: string; name: string; size: number; deviceName: string })
        void refresh()
        break
      case 'transfer-error': {
        const d = data as { id: string; name: string; reason: string; code?: string }
        const card = progressCards.get(d.id)
        if (card) {
          const why = t('err.' + (d.code ?? ''))
          card.sub.textContent = why.startsWith('err.') ? d.reason : why
          // en pause : la même carte repartira, ce n'est pas un échec
          if (d.code !== 'paused') {
            card.li.classList.add('err')
            progressCards.delete(d.id)
          }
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
        else setBusy(idByName(d.deviceName), d.bytes, d.size)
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
        setBusy(d.deviceId, d.bytes, d.size)
        break
      }
      case 'peer-sent': {
        const d = data as { deviceId: string; name: string; deviceName: string }
        endBusy(d.deviceId, true)
        void play('copy')
        // l'appareil sous les yeux porte déjà la coche
        if (currentView !== 'home' || document.hidden) toast(t('toast.sentTo', { name: d.deviceName }), d.name)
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
  use('device_open')
  currentDeviceId = id
  $('devTitle').textContent = dev.name
  $('devSeen').textContent = t('device.pairedSeen', { paired: rel(dev.createdAt), seen: rel(dev.lastSeenAt) })
  ;($('devRenameInput') as unknown as HTMLInputElement).value = dev.name
  $('devArt').innerHTML = deviceArt(lookOf(dev), dev.platform === 'ipad')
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
  const res = (await postJSON('/pair/new', { renew, again: pairAgain })) as unknown as { deviceId: string; url: string; ttlMs?: number; code?: string }
  pairIds.add(res.deviceId)
  currentPairingId = res.deviceId
  currentPairUrl = res.url
  pairExpiresAt = Date.now() + (typeof res.ttlMs === 'number' && res.ttlMs > 0 ? res.ttlMs : 3 * 60 * 1000)
  ;($('qrImg') as unknown as HTMLImageElement).src = `/api/admin/pair/${res.deviceId}/qr.svg`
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
  }
}

/** Le champ du code n'apparaît qu'une fois l'ordinateur choisi (ou son
 *  adresse tapée) : une seule chose à faire à la fois. */
function syncPeerForm() {
  const ready = !!peerTag || ($('peerAddrBox') as unknown as HTMLDetailsElement).open
  $('peerForm').classList.toggle('hidden', !ready)
  return ready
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
  if (!free.some((i) => i.tag === peerTag)) peerTag = null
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
      for (const o of list.querySelectorAll('button')) o.setAttribute('aria-pressed', String(o === b))
      syncPeerForm()
      $('peerCode').focus()
    }
    const li = document.createElement('li')
    li.append(b)
    list.append(li)
  }
  $('nearbyLooking').classList.toggle('hidden', items.length > 0)
  syncPeerForm()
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
  pairTimer = setTimeout(tickPair, 1000)
}

async function openPairModal(again?: DevicePub) {
  if (!again) use('device_add')
  pairAgain = again?.id ?? ''
  pairIds = new Set()
  pairPaired = false
  pairVisibleMs = 0
  pairLastTick = 0
  pairFwAsked = false
  await showPairCode(false)
  const st = $('pairState')
  st.classList.remove('ok')
  st.innerHTML = '<span class="spin"></span>' + t('pair.waiting')
  for (const id of ['addKind', 'pairScan', 'pairCopy']) $(id).classList.remove('hidden')
  $('addKind').classList.toggle('hidden', !!again)
  $('pairTitle').textContent = again ? t('home.reopen', { name: again.name }) : t('header.add')
  $('pairHint').textContent = t(again ? 'pair.again' : 'pair.lead')
  ;($('pairCopy') as unknown as HTMLDetailsElement).open = false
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

/** Coche verte au bout de la ligne d'un réglage qui vient d'être gardé. */
function saved(el: HTMLElement) {
  const row = el.closest<HTMLElement>('.line')
  if (!row) return
  row.classList.remove('saved')
  void row.offsetWidth
  row.classList.add('saved')
  setTimeout(() => row.classList.remove('saved'), 1500)
}

function initUI() {
  document.querySelectorAll<HTMLButtonElement>('.nav-btn').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.view !== currentView) void play('tick')
      glideTo(b.dataset.view ?? 'home')
    }
  })

  $('btnPair2').onclick = () => void openPairModal()
  for (const b of document.querySelectorAll<HTMLElement>('#addKind button')) b.onclick = () => setAddKind(b.dataset.kind === 'computer' ? 'computer' : 'phone')
  $('peerAddrBox').ontoggle = () => void syncPeerForm()
  // six chiffres tapés : rien d'autre à cliquer
  $('peerCode').oninput = () => {
    const el = $('peerCode') as unknown as HTMLInputElement
    if (el.value.replace(/\D/g, '').length === 6 && !($('btnPeerLink') as unknown as HTMLButtonElement).disabled) void linkComputer()
  }
  $('peerForm').onsubmit = (e) => {
    e.preventDefault()
    void linkComputer()
  }
  window.addEventListener('keydown', (e) => {
    if (lookKeys(e)) return e.preventDefault()
    // Ctrl+F ou ⌘F : chercher, d'où que l'on soit
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && !document.querySelector('.modal:not(.hidden), .welcome:not(.hidden)')) {
      e.preventDefault()
      if (currentView !== 'clip' && currentView !== 'activity') switchView('activity')
      const field = $(currentView === 'clip' ? 'clipSearch' : 'histSearch') as unknown as HTMLInputElement
      field.focus()
      field.select()
      return
    }
    if (e.key !== 'Escape') return
    closeDemo()
    if (isPairOpen()) closePairModal()
    if (proOpen) closePro()
    $('devModal').classList.add('hidden')
  })
  // clic à côté d'une fenêtre : elle se ferme (sauf une réception à valider)
  for (const [id, close] of [['pairModal', closePairModal], ['proModal', closePro], ['devModal', () => $('devModal').classList.add('hidden')], ['clearModal', () => $('clearModal').classList.add('hidden')]] as const)
    $(id).onpointerdown = (e) => {
      if (e.target === $(id)) close()
    }
  new ResizeObserver(() => placePill(false)).observe(document.querySelector('.tabs')!)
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
  $('btnDevClose').onclick = () => $('devModal').classList.add('hidden')
  const devName = $('devRenameInput') as unknown as HTMLInputElement
  devName.onchange = async () => {
    const name = devName.value.trim()
    if (!currentDeviceId || !name) return
    await postJSON(`/device/${currentDeviceId}/rename`, { name }).catch((e) => toast((e as Error).message))
    void refresh()
  }
  devName.onkeydown = (e) => {
    if (e.key === 'Enter') devName.blur()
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
      saved(box)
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
      saved(box)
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
  initNote()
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
      flitTo($('btnFiles'), [...fileInput.files].slice(0, 3).map(flyerOf))
      use('send_button')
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
    if (dragDepth++ > 0) return
    document.body.classList.add('dragging')
    if (currentView !== 'home') switchView('home')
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
    if (dragDepth > 0) return
    document.body.classList.remove('dragging')
    setOver(undefined)
  })
  window.addEventListener('drop', (e) => {
    e.preventDefault()
    dragDepth = 0
    document.body.classList.remove('dragging')
    const id = overId
    setOver(undefined)
    if (!e.dataTransfer?.files.length) return
    if (activeDevices().length === 0) return void openPairModal()
    if (id) sendChoice = id
    renderDevices()
    const folders = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter((x) => x?.isDirectory).map((x) => x!.name)
    flitTo({ x: e.clientX, y: e.clientY }, [...e.dataTransfer.files].slice(0, 3).map((f) => (folders.includes(f.name) ? artOf('zip') : flyerOf(f))))
    use('send_drop')
    void sendFiles([...e.dataTransfer.files], folders)
  })

  // coller (Ctrl+V, ⌘V) sur l'accueil : ce qui est copié part vers l'appareil
  // choisi, fichiers, images et textes
  window.addEventListener('paste', (e) => {
    if (currentView !== 'home' || document.querySelector('.modal:not(.hidden), .welcome:not(.hidden)')) return
    if (/^(input|textarea)$/i.test((e.target as HTMLElement).tagName ?? '')) return
    const name = sendTargetName()
    if (!name) return
    e.preventDefault()
    use('send_paste')
    const files = [...(e.clipboardData?.files ?? [])]
    if (files.length > 0) {
      flitTo($('btnPushClip'), files.slice(0, 3).map(flyerOf))
      return void sendFiles(files, [])
    }
    void pushClip()
  })
  $('btnPushClip').onclick = () => {
    use('send_clipboard')
    void pushClip()
  }
  const pushClip = async () => {
    const name = sendTargetName()
    if (!name) return
    try {
      const r = (await postJSON('/clipboard/push', { to: sendTarget() })) as { preview?: string }
      flitTo($('btnPushClip'), [artOf(isLink(r.preview ?? '') ? 'link' : 'text')])
      toast(t('toast.sentTo', { name }), r.preview)
      void refresh()
    } catch (e) {
      toast(t('toast.notSent', { name }), (e as Error).message)
    }
  }

  // chaque réglage est gardé dès qu'il change : une coche verte le confirme
  const auto = (id: string, key: string, read: (el: HTMLInputElement) => unknown) => {
    const el = $(id) as unknown as HTMLInputElement
    el.onchange = async () => {
      try {
        await postJSON('/settings', { [key]: read(el) })
        saved(el)
      } catch (e) {
        toast(t('set.saveFailed'), (e as Error).message)
      }
      void refresh()
    }
    if (el.tagName === 'INPUT' && el.type !== 'checkbox')
      el.onkeydown = (e) => {
        if (e.key === 'Enter') el.blur()
      }
  }
  const on = (el: HTMLInputElement) => el.checked
  const text = (el: HTMLInputElement) => el.value
  const num = (el: HTMLInputElement) => Number(el.value)
  auto('setName', 'deviceName', text)
  auto('setDir', 'downloadDir', text)
  auto('setTheme', 'theme', text)
  auto('setApproval', 'requireApproval', on)
  auto('setClipboard', 'clipboardAutoPush', on)
  auto('setMonthFolders', 'sortPhotosByMonth', on)
  auto('setShortcuts', 'shortcutsEnabled', on)
  auto('setAutoUpdate', 'autoUpdate', on)
  auto('setShellMenu', 'shellMenu', on)
  auto('setNotifs', 'notifications', on)
  auto('setOpenRecv', 'openOnReceive', on)
  auto('setDock', 'showInDock', on)
  auto('setSounds', 'sounds', on)
  auto('setTips', 'tips', on)
  auto('setClicks', 'clickSounds', on)
  auto('setMotion', 'motion', text)
  auto('setClipHistory', 'clipHistoryEnabled', on)
  auto('setClipMask', 'clipMaskSecrets', on)
  const skip = $('setClipSkip') as unknown as HTMLInputElement
  skip.onchange = async () => {
    try {
      const r = (await postJSON('/settings', { clipSkipSecrets: skip.checked })) as { secretsRemoved?: number }
      saved(skip)
      if (r.secretsRemoved) toast(tp(lang, 'secret.removed', r.secretsRemoved), undefined, undoClip)
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
    void refresh()
  }
  // curseurs : la valeur suit le doigt, le réglage part au relâché
  sliderOf('setMax').oninput = showSize
  auto('setMax', 'maxFileMB', (el) => sizes[num(el)] ?? 4096)
  sliderOf('setClipMax').oninput = showClipLoad
  auto('setClipMax', 'clipHistoryMaxItems', (el) => CLIP_STEPS[num(el)] ?? 200)
  $('btnDirOpen').onclick = () => void postJSON('/open-folder', {}).catch((e) => toast((e as Error).message))
  $('btnDirPick').onclick = async () => {
    try {
      const r = (await postJSON('/pick-folder', {})) as { changed?: boolean }
      if (r.changed) saved($('btnDirPick'))
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
    await refresh()
    void loadMachine()
  }
  // démonstration : au survol, au clavier, ou d'un clic (écran tactile)
  for (const b of document.querySelectorAll<HTMLElement>('[data-demo]')) {
    b.onpointerenter = (e) => e.pointerType === 'mouse' && openDemo(b)
    b.onpointerleave = (e) => e.pointerType === 'mouse' && closeDemo()
    b.onfocus = () => b.matches(':focus-visible') && openDemo(b)
    b.onblur = closeDemo
    b.onclick = (e) => (e.preventDefault(), demoOf === b && !b.matches(':hover') ? closeDemo() : openDemo(b))
  }
  const answerClip = (on: boolean) => async () => {
    $('clipAskCard').classList.add('hidden')
    await postJSON('/settings', { clipboardAutoPush: on }).catch((e) => toast(t('set.saveFailed'), (e as Error).message))
    void refresh()
  }
  $('btnClipAsk').onclick = answerClip(true)
  $('btnClipAskNo').onclick = answerClip(false)
  // la suite d'une longue liste arrive avant qu'on touche le bas
  document.querySelector('.main')!.addEventListener('scroll', (e) => {
    const m = e.target as HTMLElement
    if (demoOf) closeDemo()
    if (m.scrollHeight - m.scrollTop - m.clientHeight > 900) return
    if (currentView === 'activity') histMore?.()
    else if (currentView === 'clip') clipMore?.()
  }, { passive: true })
  ;($('shortcutDevice') as unknown as HTMLSelectElement).onchange = () => {
    currentDeviceId = ($('shortcutDevice') as unknown as HTMLSelectElement).value
    renderShortcutSection()
  }

  // langue : bascule en direct ET persiste tout de suite (sinon renderAll/refresh
  // ré-alignent la langue sur state.config.lang et annulent le changement).
  ;($('setLang') as unknown as HTMLSelectElement).onchange = (e) => {
    const v = (e.target as HTMLSelectElement).value as 'auto' | 'fr' | 'en' | 'de'
    lang = resolveLang(v, langFrom(navigator.language))
    applyI18n(lang)
    placePill(false)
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

  $('btnFeedback').onclick = () => void postJSON('/feedback', {}).catch(() => {})
  // les deux niveaux sont liés : le détaillé inclut la base, couper la base
  // coupe aussi le détaillé
  const basicBox = $('setBasicStats') as unknown as HTMLInputElement
  const fullBox = $('setTelemetry') as unknown as HTMLInputElement
  const savePrivacy = async (box: HTMLInputElement) => {
    const choice = fullBox.checked ? 'full' : basicBox.checked ? 'basic_only' : 'none'
    try {
      await chooseTelemetry(choice, 'settings')
      saved(box)
    } catch (e) {
      toast(t('set.saveFailed'), (e as Error).message)
    }
    void refresh()
  }
  basicBox.onchange = () => {
    if (!basicBox.checked) fullBox.checked = false
    void savePrivacy(basicBox)
  }
  fullBox.onchange = () => {
    if (fullBox.checked) basicBox.checked = true
    void savePrivacy(fullBox)
  }
  // la carte ne disparaît qu'une fois le choix réellement enregistré
  const answerCard = (choice: 'full' | 'basic_only') => async () => {
    try {
      await chooseTelemetry(choice, 'prompt')
      $('consentCard').classList.add('hidden')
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
  $('btnConsentMore').onclick = () => {
    const open = !$('consentMore').classList.toggle('hidden')
    $('btnConsentMore').setAttribute('aria-expanded', String(open))
    $('consentBasic').classList.toggle('hidden', !open)
  }
  $('btnConsentYes').onclick = answerCard('full')
  $('btnConsentNo').onclick = answerCard('basic_only')
  for (const b of document.querySelectorAll<HTMLElement>('[data-privacy-link]')) b.onclick = openPrivacy

  const clipSearch = $('clipSearch') as unknown as HTMLInputElement
  clipSearch.oninput = () => {
    clipFilter = clipSearch.value
    renderClipHistory()
  }
  const histSearch = $('histSearch') as unknown as HTMLInputElement
  let searchTold = 0
  histSearch.oninput = () => {
    histQuery = histSearch.value
    renderHistory()
    // comptée une fois la phrase finie, pas à chaque lettre
    clearTimeout(searchTold)
    if (histQuery.trim())
      searchTold = window.setTimeout(() => {
        use('search')
        if (!$('histNoMatch').classList.contains('hidden')) use('search_empty')
        else if (!$('histNear').classList.contains('hidden')) use('search_closest')
      }, 2000)
  }
  for (const field of [clipSearch, histSearch])
    field.onkeydown = (e) => {
      // Échap vide le champ, puis le quitte ; flèche bas passe aux résultats
      if (e.key === 'Escape' && field.value) {
        e.stopPropagation()
        field.value = ''
        field.dispatchEvent(new Event('input'))
      } else if (e.key === 'Escape' || (e.key === 'ArrowDown' && field === histSearch)) field.blur()
    }
  const askClear = $('clearModal')
  $('btnClipClear').onclick = () => {
    $('clearText').textContent = tp(lang, 'clip.clearAsk', (state?.clipTotal ?? 0) + (state?.clipHidden ?? 0))
    askClear.classList.remove('hidden')
    $('btnClearNo').focus()
  }
  $('btnClearNo').onclick = () => askClear.classList.add('hidden')
  $('btnClearYes').onclick = async () => {
    askClear.classList.add('hidden')
    try {
      const r = (await postJSON('/cliphistory/clear', {})) as { removed?: number }
      toast(tp(lang, 'clip.cleared', r.removed ?? 0), undefined, undoClip)
    } catch (e) {
      toast((e as Error).message)
    }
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

// dernier message sous « J'ai déjà acheté »
let thanked = false
let restoreMsg: { text: string; err: boolean; code?: string } | null = null
// message sous la carte d'attente du paiement
let claimStatus = ''
// vérification du paiement : une à la fois, toutes les 5 s, seulement carte
// d'attente visible et fenêtre visible (30 minutes au plus, compté par le PC)
let claimTimer: ReturnType<typeof setTimeout> | undefined
// invitations déjà signalées vues pendant ce chargement de la page
const proSeen = new Set<string>()

// La fiche Pro ne propose jamais rien : un clic sur Pro ouvre tout de suite la
// page de paiement (proCheckout). Elle sert à la suite d'un achat (attente,
// merci) et à retrouver un achat déjà fait.
let proOpen = false
function openPro() {
  proOpen = true
  $('proModal').classList.remove('hidden')
  renderProSection()
  renderProCard()
}
function closePro() {
  proOpen = false
  $('proModal').classList.add('hidden')
  // merci lu : la carte ne revient pas
  if (state?.pro?.card === 'success') void proClose()
  else renderProCard()
}
/** « J'ai déjà acheté » : l'adresse de l'achat, puis le code reçu. */
function openRestore() {
  restoreMsg = null
  openPro()
  const email = $('proRestoreEmail') as unknown as HTMLInputElement
  if (email.offsetParent) email.focus()
}

function renderProSection() {
  const pro = state?.pro
  const plan = proPlan()
  $('proSection').classList.toggle('hidden', plan === 'off')
  $('btnProChip').classList.toggle('hidden', plan !== 'trial' && plan !== 'free')
  // version gratuite : où on en est, sous les boutons d'envoi. Rien en Pro.
  $('homePro').classList.toggle('hidden', plan !== 'free')
  if (pro) $('homeProText').textContent = t('panel.free', { used: Math.min(pro.used ?? 0, pro.limit ?? 10), limit: pro.limit ?? 10 })
  if (!pro || plan === 'off') return
  const early = plan !== 'pro' && !!pro.earlyPrice && !!pro.price
  $('proStatus').textContent = early
    ? t('pro.early', { early: pro.earlyPrice!, price: pro.price!, date: fmtDay(pro.earlyUntil) })
    : plan === 'pro'
      ? t('pro.status.pro')
      : plan === 'trial'
        ? tp(lang, 'pro.status.trial', pro.trialDaysLeft ?? 0)
        : t('pro.status.free', { used: pro.used ?? 0, limit: pro.limit ?? 30 })
  $('proGo').classList.toggle('hidden', plan === 'pro')
  $('btnProBuy').textContent = t('pro.buy', { price: proPrice() })
  $('proChipText').textContent = plan === 'trial' ? tp(lang, 'pro.chip.trial', pro.trialDaysLeft ?? 0) : t('panel.pro')
  $('btnProChip').title = t('pro.buy', { price: proPrice() })
  renderRestore()
}

const RESTORE_ERRORS = new Set(['code', 'expired', 'nopurchase', 'email', 'busy', 'nochallenge', 'devices'])
const restoreErrText = (e: unknown): string =>
  e === 'offline' ? t('pro.err.offline') : t('pro.restore.err.' + (typeof e === 'string' && RESTORE_ERRORS.has(e) ? e : 'error'))

function renderRestore() {
  const email = state?.pro?.restoreEmail ?? null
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
  // un paiement qui aboutit ouvre la fiche : c'est le moment de dire merci
  if (kind === 'success' && !proOpen && !welcomeOpen) {
    proOpen = true
    $('proModal').classList.remove('hidden')
    renderProSection()
  }
  if (kind === 'success' && !thanked && document.visibilityState === 'visible') {
    thanked = true
    void play('linked')
  }
  // dans la fiche ouverte, la suite de l'achat prend toute la place ; ailleurs, la
  // carte se pose en haut des appareils
  const inSheet = proOpen && (kind === 'waiting' || kind === 'success' || kind === 'used' || kind === 'devices')
  const home = inSheet ? $('proSlot') : $('cards')
  if (card.parentElement !== home) home.append(card)
  $('proRestoreBox').classList.toggle('hidden', inSheet)
  const hidden = !kind || (welcomeOpen && kind !== 'waiting') || (proOpen && !inSheet)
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
    b.className = buy ? 'btn primary' : 'btn ghost'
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
        : t(pro.legacy ? 'pro.card.trial.bodyLegacy' : pro.oneOfEach ? 'pro.card.trial.bodyOne' : 'pro.card.trial.body', { limit: pro.limit ?? 30, price: proPrice() })
    // fin d'essai : ce que Flitdrop a déjà fait pour cette personne (vrai compte)
    const passed = (state?.history ?? []).filter((e) => e.kind === 'file' && e.status === 'ok').length
    if (kind === 'trial' && passed >= 10) body = t('pro.card.trial.passed', { n: passed }) + ' ' + body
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
      void proClose().then(openRestore)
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
  if ((kind !== 'limit' && kind !== 'trial' && kind !== 'welcome') || document.visibilityState !== 'visible' || !seen('proCard')) return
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
    if (document.hidden || !seen('proCard')) return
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
    return toast((e as Error).message)
  }
  proOpen = true
  $('proModal').classList.remove('hidden')
  await refresh()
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
  $('btnProChip').onclick = $('homePro').onclick = () => void proCheckout('settings')
  $('btnProClose').onclick = closePro
  $('btnProRestore').onclick = openRestore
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
      // le merci s'affiche dans cette même fenêtre ; déjà Pro avant : rien à dire, on ferme
      restoreMsg = null
      ;($('proRestoreCode') as unknown as HTMLInputElement).value = ''
    } else restoreMsg = { text: restoreErrText(r.error), err: true, code: r.error }
    await refresh()
    if (r.ok && proOpen && state?.pro?.card !== 'success') closePro()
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
  // déjà servi (un appareil relié, l'annonce des statistiques vue) : pas de
  // second accueil si le port, donc la mémoire de la page, a changé
  if (!autostartOffer && state?.config.basicNoticeShown === true && activeDevices().length > 0) localStorage.setItem('fd_onboard', '1')
  if (localStorage.getItem('fd_onboard') === '1' && !autostartOffer) return
  const modal = $('welcomeModal')
  modal.classList.remove('hidden')
  $('welcomeAutostart').classList.toggle('hidden', !autostartOffer)
  $('welcomeNote').classList.toggle('hidden', state?.config.basicNoticeShown === true)
  renderConsentCard()
  renderRate()
  // invitation Pro : jamais par-dessus l'accueil (reprise à sa fermeture)
  renderProCard()
  uiEvent('welcome_shown')
  noticeSeen()
  $('btnWelcome').onclick = () => {
    uiEvent('welcome_pair_clicked')
    localStorage.setItem('fd_onboard', '1')
    if (autostartOffer) {
      const enabled = ($('welcomeAutostartBox') as unknown as HTMLInputElement).checked
      if (state) state.config.autostartAsked = true
      void postJSON('/autostart', { enabled })
        .catch(() => {})
        .then(() => refresh())
    }
    // un seul bouton, une seule suite : le code à scanner. Déjà un appareil
    // (mise à jour) : directement la fenêtre.
    if (activeDevices().length === 0) void openPairModal()
    modal.classList.add('leaving')
    setTimeout(
      () => {
        modal.classList.add('hidden')
        modal.classList.remove('leaving')
        renderConsentCard()
        renderRate()
        renderProCard()
      },
      calm() ? 0 : 340,
    )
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
  sayMac(hostOs === 'mac')
}

detectHostOs()
applyI18n(lang)
applyMotion(undefined)
initUI()
switchView('home')
history.replaceState(null, '', location.pathname)
void refresh().then(() => {
  measure('page_ms', performance.now())
  connectWS()
  maybeWelcome()
})
