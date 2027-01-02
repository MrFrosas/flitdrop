import { b64uToBytes, bytesToB64u, seal, sealJSON, openJSON, open, jti } from './wdcrypto.js'
import { x25519 } from '@noble/curves/ed25519'
import { sha256 } from '@noble/hashes/sha2'
import { t as tr, tp, rtf, fmtBytes, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { KeyedNodes, VersionedList, reconcile } from './lists.js'
import { afterExpiredCode, connectError, iconHash, iconLink, shouldSuggestInstall } from './onboarding.js'
import { CryptoPool, CryptoAuthError, CryptoPoolError, type WorkerLike } from './cryptopool.js'
import { SpeedMeter, progressText } from './speed.js'
import { speedVerdict } from './speedverdict.js'
import { runPass, runFiles, afterFailure, Gate, type Lanes } from './sendpass.js'
import { fileKind } from './files.js'
import { secretKind, type SecretKind } from '../secrets.js'
import type { PcLink } from '../wifi.js'

const LANG_KEY = 'wd_lang'
let lang: Lang = resolveLang(localStorage.getItem(LANG_KEY) || undefined, langFrom(navigator.language))
// raccourcis liés à la langue courante
const t = (key: string, params?: Record<string, string | number>) => tr(lang, key, params)
const fmtSize = (bytes: number) => fmtBytes(lang, bytes)

interface Pairing {
  id: string
  keyB64: string
  // identité du PC appairé (épinglée) : on refuse de dialoguer avec un autre PC.
  instanceId?: string
}
interface HelloRes {
  desktopName: string
  platform?: string
  // app de ce téléphone, si elle est en vente (absent d'un ordinateur plus ancien)
  apps?: { ios?: string | null; android?: string | null }
  maxFileMB: number
  chunkSize: number
  requireApproval: boolean
  instanceId?: string
  // clé de session renvoyée au 1er hello : remplace la clé (éphémère) du QR.
  newKey?: string
  // la fiche que ce téléphone a déjà sur ce PC (icône reliée à part)
  sameAs?: { id: string; key: string }
  hosts?: string[]
  // fonctions de ce PC (absent d'un PC plus ancien) : 'speedtest'
  features?: string[]
}
interface OutboxItem {
  id: string
  kind: 'text' | 'file'
  name?: string
  size?: number
  mime?: string
  text?: string
  createdAt: string
}

const PAIR_KEY = 'wd_pair'
const ICON_OFF_KEY = 'wd_icon_off'
const SEEN_KEY = 'wd_seen'
const HOSTS_KEY = 'wd_hosts'
const PLATFORM_KEY = 'wd_platform'
const THEME_KEY = 'wd_theme'
const INSTALL_KEY = 'wd_install_seen'
// un premier transfert a réussi depuis ce téléphone (l'icône d'accueil n'est
// proposée qu'après)
const FIRST_OK_KEY = 'wd_first_ok'
// conseils refermés : ouvrir dans Safari, l'app existe
const TIP_KEY = 'wd_tip_'
// 8 Mo = taille de chunk du serveur (CHUNK_SIZE) : moitié moins d'allers-retours.
const SEND_CHUNK = 8 * 1024 * 1024
// nombre de chunks envoyés EN PARALLÈLE : sature le wifi au lieu d'attendre
// chaque accusé de réception (le débit passe de ~3 Mo/s à la vitesse de la ligne).
// Réduit à la volée quand le lien lâche (voir sendFile), rétabli ensuite.
const SEND_WINDOW = 4
// morceaux reçus du PC en cours de déchiffrement en même temps (4 Mo chacun)
const DL_INFLIGHT = 5
// le fichier reçu est rangé par tranches : la mémoire des morceaux est rendue
const DL_BLOB_BATCH = 64 * 1024 * 1024

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T

const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

// Chiffrement des morceaux dans des Web Workers (WebAssembly), plusieurs à la
// fois, hors du fil de la page : sur iPhone, Safari exécute la page HTTP sans
// JIT et le chiffrement en JavaScript y plafonnait à 1-3 Mo/s en gelant
// l'écran. Même format exact : le PC ne voit aucune différence. Si les
// Workers ne démarrent pas, la page chiffre elle-même, comme avant.
const pool = new CryptoPool({
  create: () => {
    if (typeof Worker !== 'function') throw new Error('Worker indisponible')
    return new Worker('/s/cw.js') as unknown as WorkerLike
  },
  // iPhone : 6 coeurs (Safari en annonce parfois moins) ; ailleurs selon l'appareil
  size: Math.min(4, Math.max(isIOS() ? 4 : 2, navigator.hardwareConcurrency || 2)),
  fallback: { seal, open },
})

let pair: Pairing | null = null
let key: Uint8Array | null = null
let hello: HelloRes | null = null
let pollTimer: number | null = null
let sending = false
// la page vient d'arriver avec un code d'appairage neuf pour ce téléphone
// (QR scanné, lien collé), et l'appairage d'avant, à remettre si ce code a
// expiré (sinon un vieux QR scanné par erreur ferait perdre le bon)
let freshPairing = false
let previousPairing: string | null = null
// Android : proposition d'installation du navigateur, quand il en fait une
let installPrompt: { prompt: () => Promise<unknown>; userChoice?: Promise<{ outcome?: string }> } | null = null

// ---------- helpers ----------

const aad = (purpose: string, extra = '') => `wd1|${pair!.id}|${purpose}${extra ? '|' + extra : ''}`

function envelope(purpose: string, obj: Record<string, unknown>): string {
  return JSON.stringify({ p: sealJSON(key!, { ...obj, ts: Date.now(), jti: jti() }, aad(purpose)) })
}

class ApiFail extends Error {
  constructor(
    msg: string,
    readonly status: number,
    readonly code?: string,
    // corps de la réponse d'erreur (limite du jour : limite, prix)
    readonly body?: Record<string, unknown>
  ) {
    super(msg)
  }
}

/** Échec dont le message est déjà une phrase traduite, à montrer telle quelle. */
class ShownError extends Error {}

/** Texte d'erreur localisé : le serveur renvoie un CODE stable, traduit ici. */
function errText(e: unknown): string {
  const f = e as ApiFail
  if (f?.code) return t('err.' + f.code)
  if (f?.message === 'Failed to fetch') return t('ph.send.lostRetry')
  return f?.message || t('err.generic', { status: f?.status ?? 0 })
}

async function post<T>(path: string, purpose: string, obj: Record<string, unknown>): Promise<T> {
  const r = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wd-device': pair!.id },
    body: envelope(purpose, obj),
  })
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string; code?: string }
    throw new ApiFail(j.code ? t('err.' + j.code) : t('err.generic', { status: r.status }), r.status, j.code, j as Record<string, unknown>)
  }
  const j = (await r.json()) as { p?: string }
  return (j.p ? openJSON(key!, j.p, aad(purpose + ':res')) : j) as T
}

/** Signale au PC un échec qu'il n'a pas pu voir lui-même (statistiques
 *  anonymes, comptées par le PC selon le choix fait sur le PC). Requête
 *  chiffrée comme les autres, vers le PC uniquement : le téléphone ne contacte
 *  jamais internet. Aucun nom de fichier, seulement une catégorie. */
function reportFail(direction: 'phone_to_pc' | 'pc_to_phone', mime: string | undefined, reason: string, itemId?: string) {
  if (!pair || !key) return
  const kind = (mime ?? '').startsWith('image/') ? 'photo' : 'file'
  const body: Record<string, unknown> = { event: 'transfer_fail', direction, kind, reason }
  if (itemId) body.itemId = itemId
  void post('/api/phone/report', 'report', body).catch(() => {})
}

/** Confirme au PC qu'un de ses fichiers est arrivé entier et déchiffré : c'est
 *  seulement là que le PC compte la réussite (identifiant d'élément seul). */
function reportReceived(itemId: string) {
  if (!pair || !key) return
  void post('/api/phone/report', 'report', { event: 'transfer_ok', direction: 'pc_to_phone', itemId }).catch(() => {})
}

// codes d'erreur que la route de téléchargement du PC renvoie elle-même, après
// les avoir comptés. Tout autre refus (appareil refusé, trop de requêtes) vient
// d'avant cette route : c'est au téléphone de le signaler.
const DL_CODES_COUNTED = new Set(['itemNotFound', 'notAFile', 'fileGone'])

function show(screen: 'scan' | 'error' | 'main') {
  for (const s of ['scan', 'error', 'main']) $(`screen-${s}`).classList.toggle('hidden', s !== screen)
}

let toastTimer: number | null = null
function toast(msg: string) {
  const t = $('toast')
  t.textContent = msg
  t.classList.remove('hidden')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => t.classList.add('hidden'), 3200)
}

function copyText(text: string): boolean {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  ta.remove()
  return ok
}

function platformLabel(): { platform: string; label: string } {
  const ua = navigator.userAgent
  if (/iPhone|iPod/.test(ua)) return { platform: 'iphone', label: 'iPhone' }
  if (/iPad/.test(ua)) return { platform: 'ipad', label: 'iPad' }
  if (/Android/.test(ua)) {
    const m = ua.match(/Android[^;]*;\s*([^;)]+)[;)]/)
    const model = m?.[1]?.trim()
    return { platform: 'android', label: model && model.length <= 24 ? model : 'Android' }
  }
  return { platform: 'web', label: 'Téléphone' }
}

/** Thème clair/sombre : 'system' suit le téléphone, sinon on force. */
function applyPhoneTheme() {
  const t = localStorage.getItem(THEME_KEY)
  if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t)
  else document.documentElement.removeAttribute('data-theme')
}

function isStandalone(): boolean {
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (navigator as unknown as { standalone?: boolean }).standalone === true
  )
}

function addManifest() {
  if (isIOS()) return
  const l = document.createElement('link')
  l.rel = 'manifest'
  l.href = 'manifest.webmanifest'
  document.head.appendChild(l)
}

/** iPhone : l'icône de l'écran d'accueil a sa propre mémoire, séparée de
 *  Safari, et ne reçoit que l'adresse de la page. L'adresse porte donc le lien
 *  de ce téléphone (dans le fragment, jamais envoyé au réseau) : l'icône
 *  s'ouvre déjà reliée, comme le même téléphone. Pas de manifeste ici (voir
 *  addManifest) : son adresse de départ remplacerait celle-ci. Ailleurs,
 *  l'icône partage la mémoire du navigateur : rien à faire. Le même lien
 *  sauve la page elle-même quand Safari a effacé sa mémoire (iconLink). */
function keepIconLink() {
  if (!pair || !isIOS() || isStandalone()) return
  history.replaceState(null, '', location.pathname + iconHash(pair, screenPrint()))
}

// ---------- appairage ----------

/** Décode un token d'appairage « id.cléB64[.instanceId] » (clé et instanceId
 *  restent dans le fragment/local, jamais envoyés en clair au réseau). */
function parseToken(raw: string): Pairing | null {
  const parts = (raw || '').trim().replace(/^#/, '').replace(/~.*$/, '').split('.')
  const [id, keyB64, instanceId] = parts
  if (id && keyB64 && id.length >= 8 && keyB64.length >= 40) {
    return instanceId ? { id, keyB64, instanceId } : { id, keyB64 }
  }
  return null
}

function loadPairing(): Pairing | null {
  // lien gardé dans l'adresse pour l'icône (keepIconLink) : l'icône le prend à
  // sa première ouverture, puis sa propre mémoire fait foi (elle a pu être
  // reliée autrement depuis). Dans un navigateur, il ne sert qu'à ce téléphone
  // dont la mémoire a été effacée, pas à un autre à qui on l'aurait envoyé.
  const icon = iconLink<Pairing>({ hash: location.hash, standalone: isStandalone(), stored: storedPairing(), forgotten: localStorage.getItem(ICON_OFF_KEY), screen: screenPrint(), parse: parseToken })
  if (icon.isLink) {
    history.replaceState(null, '', location.pathname)
    if (icon.pairing) localStorage.setItem(PAIR_KEY, JSON.stringify(icon.pairing))
    return icon.pairing
  }
  // le token peut arriver dans le fragment (#, après un scan QR) ou en query
  // (?k=, quand le raccourci PWA relance l'app depuis l'écran d'accueil).
  const incoming = parseToken(location.hash.slice(1)) || parseToken(new URLSearchParams(location.search).get('k') || '')
  if (incoming) {
    // Ancien lien du même appairage (historique du navigateur, capture du QR
    // rescannée) : chaque QR crée un appareil neuf, donc pour le même id, la
    // clé gardée ici est la plus récente (clé de session reçue après le 1er
    // contact). La remplacer par celle du QR, déjà retirée par le PC, casserait
    // un appairage qui marche.
    const kept = storedPairing()
    if (kept && kept.id === incoming.id) {
      if (!kept.instanceId && incoming.instanceId) {
        kept.instanceId = incoming.instanceId
        localStorage.setItem(PAIR_KEY, JSON.stringify(kept))
      }
      history.replaceState(null, '', location.pathname)
      return kept
    }
    notePairingSource(incoming)
    localStorage.setItem(PAIR_KEY, JSON.stringify(incoming))
    history.replaceState(null, '', location.pathname)
    return incoming
  }
  return storedPairing()
}

function storedPairing(): Pairing | null {
  try {
    const stored = JSON.parse(localStorage.getItem(PAIR_KEY) || 'null') as Pairing | null
    if (stored?.id && stored?.keyB64) return stored
  } catch {
    // ignorer
  }
  return null
}

/** Avant d'enregistrer un appairage arrivé par l'adresse ou collé : est-ce un
 *  code neuf pour ce téléphone ? On garde l'appairage d'avant au cas où. */
function notePairingSource(incoming: Pairing) {
  previousPairing = localStorage.getItem(PAIR_KEY)
  let prevId = ''
  try {
    prevId = (JSON.parse(previousPairing || 'null') as Pairing | null)?.id ?? ''
  } catch {
    prevId = ''
  }
  freshPairing = prevId !== incoming.id
}

/** Premier transfert réussi depuis ce téléphone : c'est seulement maintenant
 *  qu'on propose l'icône sur l'écran d'accueil. */
function markTransferOk() {
  if (localStorage.getItem(FIRST_OK_KEY) === '1') return
  localStorage.setItem(FIRST_OK_KEY, '1')
  renderTip()
}

function forget() {
  // l'icône garde son adresse de départ : sans ça, elle se relierait de nouveau
  if (pair) localStorage.setItem(ICON_OFF_KEY, pair.id)
  localStorage.removeItem(PAIR_KEY)
  history.replaceState(null, '', location.pathname)
  location.reload()
}

/** Adresses de secours connues (mémorisées au dernier hello réussi). */
function knownHosts(): string[] {
  try {
    const h = JSON.parse(localStorage.getItem(HOSTS_KEY) || '[]') as string[]
    return Array.isArray(h) ? h.filter((x) => typeof x === 'string' && /^[\w.-]+(:\d+)?$/.test(x)) : []
  } catch {
    return []
  }
}

/** Si l'IP du PC a changé, proposer les autres adresses connues : un tap et la
 *  clé suit dans le fragment d'URL (jamais envoyée au réseau), zéro re-scan. */
function renderAltHosts() {
  const box = $('altHosts')
  box.innerHTML = ''
  const current = location.host
  const alts = knownHosts().filter((h) => h !== current)
  if (!pair || alts.length === 0) return box.classList.add('hidden')
  box.classList.remove('hidden')
  const title = document.createElement('p')
  title.className = 'small'
  title.textContent = t('ph.altHint')
  box.appendChild(title)
  for (const h of alts.slice(0, 4)) {
    const a = document.createElement('a')
    a.textContent = t('ph.reconnectVia', { host: h.split(':')[0] ?? h })
    a.href = `http://${h}/s/#${pair.id}.${pair.keyB64}${pair.instanceId ? '.' + pair.instanceId : ''}`
    box.appendChild(a)
  }
}

// PC introuvable (éteint, Flitdrop quitté ou relancé, téléphone pas encore sur
// le wifi) : on réessaie tout seul, de plus en plus espacé, et tout de suite
// quand la page revient au premier plan ou que le réseau revient. Plus besoin
// de rescanner le QR code ni de recréer l'icône de l'écran d'accueil.
let autoRetryTimer = 0
let autoRetryDelay = 2000
function scheduleAutoRetry() {
  clearTimeout(autoRetryTimer)
  if (document.hidden) return
  autoRetryTimer = window.setTimeout(() => void connect(), autoRetryDelay)
  autoRetryDelay = Math.min(autoRetryDelay * 1.6, 15000)
}
function stopAutoRetry() {
  clearTimeout(autoRetryTimer)
  autoRetryTimer = 0
  autoRetryDelay = 2000
  $('errAuto').classList.add('hidden')
}
const retryNow = () => {
  if (autoRetryTimer && !document.hidden) {
    autoRetryDelay = 2000
    void connect()
  }
}
document.addEventListener('visibilitychange', retryNow)
window.addEventListener('online', retryNow)
window.addEventListener('pageshow', retryNow)

/** Empreinte du modèle (taille d'écran, densité, version du système) : le PC
 *  reconnaît le même téléphone quand il revient avec un appairage neuf. */
function screenPrint(): string {
  const w = Math.round(Math.min(screen.width, screen.height))
  const h = Math.round(Math.max(screen.width, screen.height))
  return `${w}x${h}@${Math.round(devicePixelRatio * 100) / 100}`
}
function hwPrint(): string {
  const ua = navigator.userAgent
  const os = ua.match(/OS (\d+)[_.](\d+)/) ?? ua.match(/Android (\d+)(?:\.(\d+))?/)
  return `${screenPrint()}|${os ? `${os[1]}.${os[2] ?? 0}` : ''}`
}

/** Appairage neuf alors que ce téléphone en avait un autre (rescanné, code
 *  tapé) : preuve, chiffrée avec la clé de l'ancien, que c'est le même
 *  téléphone. Le PC remplace l'ancien au lieu d'en afficher deux. */
function previousProof(): { id: string; proof: string } | undefined {
  if (!freshPairing || !previousPairing || !pair) return undefined
  try {
    const old = JSON.parse(previousPairing) as Pairing | null
    if (!old?.id || !old.keyB64 || old.id === pair.id) return undefined
    if (old.instanceId && pair.instanceId && old.instanceId !== pair.instanceId) return undefined
    const proof = sealJSON(b64uToBytes(old.keyB64), { id: pair.id, ts: Date.now(), jti: jti() }, `wd1|${old.id}|replace`)
    return { id: old.id, proof }
  } catch {
    return undefined
  }
}

/** L'image de l'ordinateur relié : un Mac, un PC, un Linux. */
function paintPc() {
  const p = localStorage.getItem(PLATFORM_KEY)
  const src = `/assets/art/${p === 'windows' || p === 'linux' ? p : 'mac'}.webp`
  for (const id of ['pcArt', 'errArt']) if (!($(id) as HTMLImageElement).src.endsWith(src)) ($(id) as HTMLImageElement).src = src
}

async function connect() {
  const { platform, label } = platformLabel()
  try {
    hello = await post<HelloRes>('/api/phone/hello', 'hello', { deviceLabel: label, platform, hw: hwPrint(), prev: previousProof(), icon: isStandalone() })
    // ce téléphone a déjà une fiche (icône reliée à part, page rouverte avec le
    // code de l'ordinateur) : il la reprend, l'ordinateur n'en montre qu'une
    const same = hello.sameAs
    if (same && typeof same.id === 'string' && typeof same.key === 'string' && same.id !== pair!.id) {
      const mine = parseToken(`${same.id}.${same.key}${hello.instanceId ? '.' + hello.instanceId : ''}`)
      if (mine) {
        pair = mine
        key = b64uToBytes(mine.keyB64)
        localStorage.setItem(PAIR_KEY, JSON.stringify(mine))
        freshPairing = false
        previousPairing = null
        hello = await post<HelloRes>('/api/phone/hello', 'hello', { deviceLabel: label, platform, hw: hwPrint(), icon: isStandalone() })
      }
    }
    // épinglage du PC : si on connaît déjà l'identité appairée, elle doit
    // correspondre ; sinon un AUTRE PC répond à cette adresse (wifi partagé,
    // IP recyclée) et on refuse plutôt que de mélanger les données.
    if (hello.instanceId) {
      if (pair!.instanceId && pair!.instanceId !== hello.instanceId) {
        $('errTitle').textContent = t('ph.err.notThisPc')
        $('errMsg').textContent = t('ph.err.notThisPcMsg')
        $('altHosts').classList.add('hidden')
        show('error')
        return
      }
      if (!pair!.instanceId) {
        pair!.instanceId = hello.instanceId
        localStorage.setItem(PAIR_KEY, JSON.stringify(pair))
      }
    }
    // rotation de clé : au 1er appairage, le PC renvoie une clé de session (la
    // réponse a été déchiffrée avec la clé du QR) ; on l'adopte pour la suite,
    // rendant une éventuelle photo du QR inutilisable.
    if (hello.newKey && pair) {
      pair.keyB64 = hello.newKey
      key = b64uToBytes(hello.newKey)
      localStorage.setItem(PAIR_KEY, JSON.stringify(pair))
    }
    if (hello.platform) localStorage.setItem(PLATFORM_KEY, hello.platform)
    paintPc()
    $('pcName').textContent = hello.desktopName
    offline = false
    renderState()
    renderFeed()
    $('menuInfo').textContent = t('ph.menuInfo', { name: hello.desktopName })
    if (hello.hosts?.length) {
      const merged = [location.host, ...hello.hosts].filter((v, i, arr) => arr.indexOf(v) === i)
      localStorage.setItem(HOSTS_KEY, JSON.stringify(merged.slice(0, 6)))
    }
    keepIconLink()
    stopAutoRetry()
    show('main')
    // test de vitesse : seulement si ce PC sait y répondre
    $('btnSpeed').classList.toggle('hidden', !hello.features?.includes('speedtest'))
    // iPhone sans WebAssembly : presque toujours le mode Isolement, qui coupe
    // aussi le JIT. Les transferts y sont très lents : on le dit, avec la sortie.
    const slow = $('slowHint')
    slow.textContent = t('st.lockdown')
    slow.classList.toggle('hidden', !(isIOS() && typeof WebAssembly !== 'object'))
    startPolling()
    freshPairing = false
    previousPairing = null
    renderTip()
  } catch (e) {
    const err = e as ApiFail
    const kind = connectError({ status: err.status, code: err.code, fresh: freshPairing, standalone: isStandalone() })
    // PC injoignable : peut-être aucun wifi en commun ; le partage de connexion
    // du téléphone en tient lieu (fichiers directs, jamais par Internet)
    $('errNoWifi').classList.toggle('hidden', kind !== 'notFound')
    // « Oublier ce PC » n'a pas de sens sur un code expiré : il effacerait
    // l'appairage d'avant, tout juste remis
    $('btnForget').classList.toggle('hidden', kind === 'expired')
    if (kind === 'expired') {
      // le PC a déjà remplacé ce code : on le dit, et l'appairage d'avant
      // (s'il y en avait un) redevient celui de ce téléphone, en mémoire
      // aussi : « Réessayer » repart avec lui, pas avec le code expiré
      $('errTitle').textContent = t('ph.err.expired')
      $('errMsg').textContent = t('ph.err.expiredMsg')
      $('altHosts').classList.add('hidden')
      const back = afterExpiredCode<Pairing>(previousPairing)
      if (back.pairing && previousPairing) localStorage.setItem(PAIR_KEY, previousPairing)
      else localStorage.removeItem(PAIR_KEY)
      pair = back.pairing
      key = pair ? b64uToBytes(pair.keyB64) : null
      freshPairing = false
      previousPairing = null
    } else if (kind === 'wrongPc') {
      $('errTitle').textContent = t('ph.err.wrongPc')
      $('errMsg').textContent = t('ph.err.wrongPcMsg')
      $('altHosts').classList.add('hidden')
    } else if (kind === 'paused') {
      $('errTitle').textContent = t('ph.err.paused')
      $('errMsg').textContent = t('ph.err.pausedMsg')
      $('altHosts').classList.add('hidden')
    } else if (kind === 'revoked') {
      $('errTitle').textContent = t('ph.err.revoked')
      $('errMsg').textContent = t('ph.err.revokedMsg')
      $('altHosts').classList.add('hidden')
    } else {
      $('errTitle').textContent = t('ph.err.notFound')
      $('errMsg').textContent = t('ph.err.notFoundMsg')
      renderAltHosts()
    }
    if (kind === 'notFound' && pair && key) {
      $('errAuto').classList.remove('hidden')
      scheduleAutoRetry()
    } else stopAutoRetry()
    show('error')
  }
}

// ---------- envoi de fichiers ----------

interface QueueUI {
  li: HTMLLIElement
  bar: HTMLElement
  state: HTMLElement
}

function queueItem(name: string, size: number): QueueUI {
  const li = document.createElement('li')
  li.className = 'row'
  li.innerHTML = `<img class="pic" alt=""><div class="hit"><span class="nm"></span><span class="sb"></span></div><span class="bar"><i></i></span>`
  ;(li.querySelector('.pic') as HTMLImageElement).src = fileArt(name)
  ;(li.querySelector('.nm') as HTMLElement).textContent = name
  const state = li.querySelector('.sb') as HTMLElement
  state.textContent = fmtSize(size)
  $('sendQueue').prepend(li)
  return { li, bar: li.querySelector('.bar i') as HTMLElement, state }
}

// ---------- la ligne sous le nom de l'ordinateur ----------
// Une seule phrase à la fois : ce qui part, sinon un « c'est arrivé » bref,
// sinon si l'ordinateur est là.
let offline = false
let going: { at: number; of: number; big: boolean } | null = null
let said = ''
let sayTimer = 0
function say(text: string) {
  said = text
  clearTimeout(sayTimer)
  sayTimer = window.setTimeout(() => {
    said = ''
    renderState()
  }, 3500)
  renderState()
}
function renderState() {
  $('statusDot').className = 'dot' + (going ? ' busy' : offline && !said ? ' off' : '')
  $('stateText').textContent = going
    ? (going.of > 1 ? t('ph.send.many', { a: going.at, b: going.of }) : t('ph.send.one')) + (going.big ? ' ' + t('ph.send.keepOn') : '')
    : said || t(offline ? 'ph.state.off' : 'ph.state.ready')
}

/** Ce qui part s'envole du bouton vers l'ordinateur. */
function fly(src: string, from: HTMLElement, delay = 0) {
  if (typeof Element.prototype.animate !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const pc = $('pcArt')
  const a = from.getBoundingClientRect()
  const b = pc.getBoundingClientRect()
  // ordinateur sorti de l'écran (liste défilée) : rien à montrer
  if (b.bottom < 40) return
  const at = (x: number, y: number, s: number) => `translate(${Math.round(x - 28)}px, ${Math.round(y - 28)}px) scale(${s})`
  const x0 = a.left + a.width / 2
  const y0 = a.top
  const x1 = b.left + b.width / 2
  const y1 = b.top + b.height * 0.4
  const img = new Image()
  img.className = 'flying'
  img.alt = ''
  img.src = src
  document.body.appendChild(img)
  const run = img.animate(
    [
      { transform: at(x0, y0, 0.5), opacity: 0 },
      { transform: at(x0, y0 - 30, 1.1), opacity: 1, offset: 0.3 },
      { transform: at(x1, y1, 0.35), opacity: 0 },
    ],
    { duration: 640, delay, easing: 'cubic-bezier(0.45, 0, 0.3, 1)', fill: 'both' }
  )
  run.onfinish = () => {
    img.remove()
    pc.classList.remove('land')
    void pc.offsetWidth
    pc.classList.add('land')
  }
}

/** Un morceau chiffré vers le PC. XMLHttpRequest plutôt que fetch : lui seul
 *  dit combien d'octets sont déjà partis, pour une barre et une vitesse qui
 *  bougent en continu (et plus seulement tous les 8 Mo). */
function postChunk(tid: string, n: number, sealed: Uint8Array, onSent: (bytes: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest()
    x.open('POST', `/api/phone/transfer/${tid}/chunk/${n}`)
    x.setRequestHeader('content-type', 'application/octet-stream')
    x.setRequestHeader('x-wd-device', pair!.id)
    x.upload.onprogress = (e) => onSent(e.loaded)
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) return resolve()
      let j: { code?: string } = {}
      try {
        j = JSON.parse(x.responseText) as { code?: string }
      } catch {
        j = {}
      }
      reject(new ApiFail(j.code ? t('err.' + j.code) : t('err.generic', { status: x.status }), x.status, j.code))
    }
    // coupure réseau : statut 0, repris plus loin (jamais une erreur « dure »)
    x.onerror = x.onabort = x.ontimeout = () => reject(new ApiFail(t('ph.send.lostRetry'), 0))
    x.send(sealed as unknown as XMLHttpRequestBodyInit)
  })
}

async function sendChunk(tid: string, n: number, sealed: Uint8Array, onSent: (bytes: number) => void): Promise<void> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      onSent(0)
      return await postChunk(tid, n, sealed, onSent)
    } catch (e) {
      lastErr = e
      if (e instanceof ApiFail && e.status && e.status !== 429 && e.status < 500) throw e
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)))
    }
  }
  throw lastErr
}

async function transferStatus(tid: string): Promise<{ received: number; chunks: number; have?: number[] } | null> {
  const r = await fetch(`/api/phone/transfer/${tid}/status`, { headers: { 'x-wd-device': pair!.id } })
  if (!r.ok) return null
  return (await r.json()) as { received: number; chunks: number; have?: number[] }
}

// voies partagées par tous les fichiers en route (voir sendpass.ts)
const lanesOf = new Gate(SEND_WINDOW)

/** Envoie un fichier dans sa ligne de la liste. 'limited' : le PC a refusé
 *  au départ, limite du jour atteinte (rien n'est parti). */
async function sendFile(file: File, ui: QueueUI): Promise<'done' | 'failed' | 'limited'> {
  const fallbackName = t('hist.file')
  if (file.size === 0) {
    ui.li.classList.add('err')
    ui.state.textContent = t('ph.send.empty')
    return 'failed'
  }
  const maxBytes = (hello?.maxFileMB ?? 8192) * 1024 * 1024
  if (file.size > maxBytes) {
    ui.li.classList.add('err')
    ui.state.textContent = t('ph.send.tooBig', { size: fmtSize(maxBytes) })
    reportFail('phone_to_pc', file.type, 'tooBig')
    return 'failed'
  }
  const chunkSize = SEND_CHUNK
  const chunks = Math.ceil(file.size / chunkSize)
  let tid = ''
  // rafraîchit vitesse et temps restant même sans nouvel octet (lien bloqué)
  let ticker: number | undefined
  try {
    // date du fichier : un PC avec Flitdrop Pro range photos et vidéos par
    // mois ; un PC plus ancien ignore ce champ
    const lastModified = Number.isFinite(file.lastModified) && file.lastModified > 0 ? file.lastModified : undefined
    const init = await post<{ transferId: string }>('/api/phone/transfer/init', 'init', {
      meta: { name: file.name || fallbackName, size: file.size, mime: file.type || undefined, chunkSize, chunks, lastModified },
    })
    tid = init.transferId
    const acked = new Set<number>()
    let sentBytes = 0
    let resumes = 0
    // octets déjà partis des morceaux en cours d'envoi (non encore confirmés)
    const moving = new Map<number, number>()
    const meter = new SpeedMeter()
    let lastPaint = 0
    // pendant une reprise, la ligne dit « Connexion perdue, reprise… »
    let pausing = false
    const paint = (force = false) => {
      const now = Date.now()
      if (pausing || (!force && now - lastPaint < 250)) return
      lastPaint = now
      let live = sentBytes
      for (const v of moving.values()) live += v
      live = Math.min(file.size, live)
      meter.add(live)
      ui.bar.style.width = Math.floor((live / file.size) * 100) + '%'
      ui.state.textContent = progressText(lang, live, file.size, meter.rate())
    }
    ticker = window.setInterval(() => paint(), 1000)

    // envoie un chunk : lecture, chiffrement dans un Worker (pendant que les
    // autres morceaux partent sur le réseau), envoi (sendChunk retente déjà 3×
    // les erreurs transitoires)
    const sendOne = (n: number) => lanesOf.run(async () => {
      const slice = file.slice(n * chunkSize, Math.min((n + 1) * chunkSize, file.size))
      const len = slice.size
      // `plain` part au Worker (sans copie) : ne plus s'en servir ensuite
      const sealOnce = async () => pool.seal(key!, new Uint8Array(await slice.arrayBuffer()), aad('chunk', `${tid}|${n}`))
      let sealed: Uint8Array
      try {
        sealed = await sealOnce()
      } catch (e) {
        // Worker perdu avec ce morceau : on le relit et on le rechiffre (un
        // autre Worker, ou la page)
        if (!(e instanceof CryptoPoolError)) throw e
        sealed = await sealOnce()
      }
      try {
        await sendChunk(tid, n, sealed, (bytes) => {
          moving.set(n, Math.min(len, bytes))
          paint()
        })
      } finally {
        moving.delete(n)
      }
      acked.add(n)
      sentBytes += len
      paint(true)
    })

    const isHard = (e: ApiFail) => !!e.status && e.status !== 429 && e.status < 500 && e.status !== 408

    // morceaux en route à la fois : moins quand le lien lâche (sendpass.ts)
    const lanes: Lanes = { lanes: SEND_WINDOW, okStreak: 0 }
    // tout autre échec (lecture du fichier, chiffrement) : repris comme une
    // coupure, et jamais un message technique à l'écran
    const toFail = (e: unknown) => (e instanceof ApiFail ? e : new ApiFail(t('ph.send.lostRetry'), 0))
    // abandon seulement après 30 reprises ET 8 minutes sans aucun morceau
    // arrivé : un PC en veille ou un téléphone hors de portée un moment
    // reprennent (le temps seul ne suffit pas : un écran verrouillé fige les
    // minuteurs, puis l'heure saute d'un coup)
    let lastProgress = Date.now()

    // boucle reprenable : si le réseau coupe, on resynchronise avec le PC
    // (quels chunks lui manquent) et on repart, sans jamais renvoyer ce qui
    // est déjà arrivé.
    while (acked.size < chunks) {
      const before = acked.size
      const failures = await runPass(chunks, acked, lanes, SEND_WINDOW, sendOne, toFail)
      if (failures.length) {
        const hard = failures.find(isHard)
        if (hard) throw hard
        // des morceaux sont passés depuis la dernière coupure : on repart de zéro
        if (acked.size > before) {
          resumes = 0
          lastProgress = Date.now()
        }
        if (resumes >= 30 && Date.now() - lastProgress >= 8 * 60_000) throw failures[0]
        resumes++
        // lien qui lâche : moins de morceaux à la fois
        afterFailure(lanes)
        pausing = true
        ui.state.textContent = t('ph.send.lost')
        await new Promise((r) => setTimeout(r, Math.min(4000, 500 * 2 ** Math.min(resumes - 1, 3))))
        // reprendre à l'octet près : le PC nous dit quels chunks il a déjà
        const st = await transferStatus(tid).catch(() => null)
        if (st?.have) {
          acked.clear()
          sentBytes = 0
          for (const i of st.have) {
            acked.add(i)
            sentBytes += i === chunks - 1 ? file.size - (chunks - 1) * chunkSize : chunkSize
          }
        }
        pausing = false
      }
    }
    await post(`/api/phone/transfer/${tid}/finish`, 'finish', { transferId: tid })
    ui.bar.style.width = '100%'
    ui.li.classList.add('ok')
    ui.state.textContent = t('ph.send.arrived')
    // arrivé : la ligne s'efface, la liste ne garde que ce qui demande un regard
    setTimeout(() => ui.li.classList.add('gone'), 1400)
    setTimeout(() => ui.li.remove(), 1750)
    markTransferOk()
    return 'done'
  } catch (e) {
    const limit = tid ? null : limitOf(e)
    if (limit) {
      dailyLimit = limit
      return 'limited'
    }
    const err = e as ApiFail
    // le PC compte lui-même les échecs qu'il voit ; on ne signale que la coupure
    // avant le tout début du transfert, qu'il n'a jamais vue.
    if (!tid && !err.status) reportFail('phone_to_pc', file.type, 'network')
    ui.li.classList.add('err')
    ui.state.textContent = err.code === 'refused' ? t('ph.send.refused') : errText(err)
    return 'failed'
  } finally {
    clearInterval(ticker)
  }
}

// ---------- limite du jour (Flitdrop Pro, version gratuite du PC) ----------
// Le PC refuse un fichier au-delà de sa limite du jour (402 « daily_limit »),
// au départ, jamais en route. Ce fichier et les suivants restent listés
// « En attente », un message calme dit pourquoi, et l'envoi reprend tout seul
// dès que le PC le permet (Pro débloqué sur le PC, ou le lendemain : la liste
// relue toutes les 6 s le dit). Les fichiers attendent dans la
// mémoire de la page : une page rechargée les oublie.
interface DailyLimit {
  limit: number
  price?: string
}
const parked: { file: File; ui: QueueUI }[] = []
let dailyLimit: DailyLimit | null = null

function limitOf(e: unknown): DailyLimit | null {
  if (!(e instanceof ApiFail) || e.status !== 402 || e.body?.error !== 'daily_limit') return null
  const limit = Number(e.body.limit)
  const price = typeof e.body.price === 'string' && e.body.price.length <= 24 ? e.body.price : undefined
  return { limit: Number.isInteger(limit) && limit > 0 ? limit : 30, price }
}

function renderLimitNote() {
  const box = $('limitNote')
  const show = parked.length > 0 && !!dailyLimit
  box.classList.toggle('hidden', !show)
  if (!show || !dailyLimit) return
  const n = dailyLimit.limit
  ;(box.querySelector('.limit-msg') as HTMLElement).textContent = dailyLimit.price
    ? t('ph.limit.msg', { n, price: dailyLimit.price })
    : t('ph.limit.msgNoPrice', { n })
  ;(box.querySelector('.limit-wait') as HTMLElement).textContent = tp(lang, 'ph.limit.waiting', parked.length)
}

function park(file: File, ui: QueueUI) {
  ui.li.classList.remove('err', 'ok')
  ui.li.classList.add('wait')
  ui.bar.style.width = '0%'
  ui.state.textContent = t('ph.limit.row')
  parked.push({ file, ui })
}

/** Le PC permet de nouveau d'envoyer : ce qui attendait repart, dans l'ordre. */
function resumeParked() {
  if (sending || parked.length === 0) return
  const batch = parked.splice(0)
  renderLimitNote()
  void sendFiles(
    batch.map((p) => p.file),
    batch.map((p) => p.ui)
  )
}

// fichiers choisis pendant un envoi : ils partent juste après
const nextUp: File[] = []

async function sendFiles(files: FileList | File[], rows?: QueueUI[]) {
  const list = [...files]
  if (sending) return void nextUp.push(...list)
  sending = true
  // les échecs d'avant ont été vus : ils laissent la place
  for (const li of document.querySelectorAll('#sendQueue .err')) li.remove()
  // gros envoi : l'iPhone qui se verrouille met la page en pause
  const big = list.reduce((a, f) => a + f.size, 0) > 100 * 1024 * 1024
  let seen = 0
  let ok = 0
  const count = () => {
    going = { at: Math.min(seen + 1, list.length), of: list.length, big }
    renderState()
  }
  const uis: (QueueUI | undefined)[] = rows ? [...rows] : []
  const rowOf = (i: number): QueueUI => (uis[i] ??= queueItem(list[i]!.name || t('hist.file'), list[i]!.size))
  count()
  const left = await runFiles(
    list.length,
    (i) => list[i]!.size > SEND_WINDOW * SEND_CHUNK,
    async (i) => {
      const ui = rowOf(i)
      if (rows) {
        ui.li.classList.remove('wait')
        ui.state.textContent = fmtSize(list[i]!.size)
      }
      const end = await sendFile(list[i]!, ui)
      if (end === 'limited') return false
      if (end === 'done') ok++
      seen++
      count()
      return true
    }
  )
  // limite atteinte pendant ce lot : le reste attend, sans rien demander au PC
  for (const i of left) park(list[i]!, rowOf(i))
  renderLimitNote()
  going = null
  sending = false
  if (ok) say(tp(lang, 'ph.send.ok', ok))
  else renderState()
  if (nextUp.length) void sendFiles(nextUp.splice(0))
}

// ---------- ce qui vient de l'ordinateur ----------
// Une seule liste, du plus récent au plus ancien : les fichiers envoyés ici, et
// ce qui a été copié sur l'ordinateur. Toucher une ligne fait la seule chose
// utile : prendre le fichier, ou copier le texte.

interface ClipEntry {
  id: string
  ts: string
  text: string
  kind: 'text' | 'image'
  source: string
  /** un mot de passe, une clé, un code : masqué tant qu'on ne demande pas */
  secret?: SecretKind | null
  image?: { thumb: string; w: number; h: number }
}
/** Une ligne de la liste. */
interface FeedItem {
  id: string
  ts: string
  kind: 'file' | 'image' | 'text'
  text: string
  /** fichier qui attend sur l'ordinateur */
  out?: OutboxItem
  clip?: ClipEntry
}
type FeedKind = 'all' | 'files' | 'texts'

const GOT_KEY = 'wd_got'
const FEED_STEP = 40
const DOTS = '•'.repeat(10)
const LINK = /^https?:\/\/[^\s]+$/i
const ICON = {
  down: '<path d="M12 5v12M6.5 12 12 17.5 17.5 12"/>',
  copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="3"/><path d="M15.5 8.5V7a2.5 2.5 0 0 0-2.5-2.5H7A2.5 2.5 0 0 0 4.5 7v6A2.5 2.5 0 0 0 7 15.5h1.5"/>',
  ok: '<path d="m5.5 12.5 4.3 4.3L18.5 8"/>',
  eye: '<path d="M2.8 12S6 5.8 12 5.8 21.2 12 21.2 12 18 18.2 12 18.2 2.8 12 2.8 12Z"/><circle cx="12" cy="12" r="2.8"/>',
  eyeOff: '<path d="M4 4l16 16M9.9 6.1A9 9 0 0 1 12 5.8c6 0 9.2 6.2 9.2 6.2a15 15 0 0 1-3 3.7M6.3 7.7A14.500 14.500 0 0 0 2.800 12S6 18.200 12 18.200a9 9 0 0 0 4.200-1"/>',
  open: '<path d="M9 6h9v9M18 6 7 17"/>',
}
const svg = (i: keyof typeof ICON) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[i]}</svg>`

const outboxList = new VersionedList<OutboxItem[]>()
// `shared` faux : l'ordinateur ne partage pas son presse-papiers avec CE
// téléphone. `me` : le nom de ce téléphone là-bas (ce qu'il a envoyé lui-même
// n'a pas à lui revenir). Absents d'un ordinateur plus ancien.
const clipList = new VersionedList<{ items: ClipEntry[]; enabled: boolean; shared: boolean; me: string }>()
const feedNodes = new KeyedNodes<HTMLLIElement>()
// téléchargements en cours : leur ligne n'est jamais recréée ni retirée
const downloading = new Set<string>()
let feed = new Map<string, FeedItem>()
let feedKind: FeedKind = 'all'
let feedMax = FEED_STEP
let maskSecrets = true

// déjà pris sur ce téléphone (retenu d'une ouverture à l'autre)
const got = new Set<string>(
  (() => {
    try {
      const l = JSON.parse(localStorage.getItem(GOT_KEY) || '[]') as unknown
      return Array.isArray(l) ? l.filter((x): x is string => typeof x === 'string') : []
    } catch {
      return []
    }
  })()
)
function noteGot(id: string) {
  got.add(id)
  localStorage.setItem(GOT_KEY, JSON.stringify([...got].slice(-300)))
}

const fileArt = (name: string) => `/assets/art/f-${fileKind(name).cls}.webp`

/** Les deux listes de l'ordinateur, fondues en une. */
function buildFeed(): FeedItem[] {
  const out = outboxList.data ?? []
  const clip = clipList.data
  const clips = clip?.enabled ? clip.items.filter((e) => !clip.me || e.source !== clip.me) : []
  const texts = new Set((clip?.enabled ? clip.items : []).map((e) => e.text))
  const taken = new Set<string>()
  const items: FeedItem[] = clips.map((e) => {
    // image copiée déjà demandée : son fichier attend sous « image-<id>.png »
    const file = e.kind === 'image' ? out.find((o) => o.kind === 'file' && o.name?.startsWith(`image-${e.id}`)) : undefined
    if (file) taken.add(file.id)
    return { id: 'c' + e.id, ts: e.ts, kind: e.kind, text: e.text, clip: e, out: file }
  })
  for (const o of out) {
    if (taken.has(o.id)) continue
    // un texte copié sur l'ordinateur est déjà dans la liste
    if (o.kind === 'text' && texts.has(o.text ?? '')) continue
    items.push({ id: 'o' + o.id, ts: o.createdAt, kind: o.kind, text: o.kind === 'text' ? (o.text ?? '') : (o.name ?? t('hist.file')), out: o })
  }
  return items.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
}

const isText = (i: FeedItem) => i.kind === 'text'

function renderFeed() {
  const all = buildFeed()
  feed = new Map(all.map((i) => [i.id, i]))
  const texts = all.filter(isText).length
  const both = texts > 0 && texts < all.length
  if (!both) feedKind = 'all'
  $('feedTitle').textContent = t('ph.from', { name: hello?.desktopName ?? '' })
  $('feedChips').classList.toggle('hidden', !both)
  for (const b of document.querySelectorAll<HTMLElement>('.chip')) b.setAttribute('aria-pressed', String(b.dataset.kind === feedKind))
  const wanted = all.filter((i) => feedKind === 'all' || (feedKind === 'texts') === isText(i))
  const shown = wanted.slice(0, feedMax)
  const nodes = feedNodes.sync(shown, `${lang}|${maskSecrets}`, feedRow, downloading)
  for (const i of shown) paintRow(i.id)
  reconcile($('feedList'), nodes)
  paintNew()
  $('btnMore').classList.toggle('hidden', wanted.length <= shown.length)
  const clip = clipList.data
  $('feedEmpty').classList.toggle('hidden', all.length > 0 || !outboxList.data)
  $('feedEmpty').textContent = clip && !clip.shared ? t('ph.clip.notShared') : clip && !clip.enabled ? t('ph.clip.disabled') : t('ph.feed.empty')
}

/** Petite ligne grise, et l'icône de droite : tout ce qui bouge sur une ligne. */
function paintRow(id: string) {
  const item = feed.get(id)
  const li = feedNodes.node(id)
  if (!item || !li || downloading.has(id) || li.classList.contains('err') || li.dataset.flash) return
  const mine = got.has(id)
  li.classList.toggle('ok', mine && !isText(item))
  const go = isText(item) ? 'copy' : mine ? 'ok' : 'down'
  const mark = li.querySelector('.go') as HTMLElement
  if (mark.dataset.i !== go) {
    mark.dataset.i = go
    mark.innerHTML = svg(go)
  }
  const bits: string[] = []
  const secret = secretOf(item)
  if (secret) bits.push(t('secret.' + secret))
  if (item.kind === 'file') bits.push(mine ? t('ph.recv.done') : fmtSize(item.out?.size ?? 0))
  if (item.kind === 'image' && mine) bits.push(t('ph.recv.done'))
  // d'un autre appareil, passé par l'ordinateur : on dit lequel
  if (item.clip && item.clip.source !== 'pc') bits.push(item.clip.source)
  bits.push(rtf(lang, item.ts))
  const sub = bits.join(' · ')
  const el = li.querySelector('.sb') as HTMLElement
  if (el.textContent !== sub) el.textContent = sub
}

const secretOf = (i: FeedItem): SecretKind | null => (maskSecrets && isText(i) ? (i.clip?.secret ?? secretKind(i.text)) : null)

/** Un mot sur la ligne même, là où le doigt vient de toucher. */
function flash(li: HTMLLIElement, id: string, text: string) {
  li.dataset.flash = '1'
  li.classList.add('ok')
  ;(li.querySelector('.sb') as HTMLElement).textContent = text
  const mark = li.querySelector('.go') as HTMLElement
  mark.dataset.i = 'ok'
  mark.innerHTML = svg('ok')
  setTimeout(() => {
    delete li.dataset.flash
    li.classList.remove('ok')
    paintRow(id)
  }, 1800)
}

function feedRow(item: FeedItem): HTMLLIElement {
  const li = document.createElement('li')
  li.className = 'row'
  li.innerHTML = `<img class="pic" alt=""><button class="hit"><span class="nm"></span><span class="sb"></span></button><span class="go"></span><span class="bar hidden"><i></i></span>`
  const pic = li.querySelector('.pic') as HTMLImageElement
  const nm = li.querySelector('.nm') as HTMLElement
  const go = li.querySelector('.go') as HTMLElement
  const hit = li.querySelector('.hit') as HTMLButtonElement
  const extra = (icon: keyof typeof ICON, label: string, el: HTMLElement) => {
    el.className = 'act'
    el.innerHTML = svg(icon)
    el.setAttribute('aria-label', label)
    li.insertBefore(el, go)
    return el
  }
  if (isText(item)) {
    const secret = secretOf(item)
    const link = LINK.test(item.text.trim())
    pic.src = `/assets/art/${secret ? 'f-key' : link ? 'f-link' : 'f-text'}.webp`
    const say = (open: boolean) => {
      // une adresse se lit mieux sans « https:// »
      nm.textContent = !open ? DOTS : link ? item.text.trim().replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '') : item.text.slice(0, 400)
      nm.classList.toggle('dots', !open)
    }
    say(!secret)
    if (secret) {
      let timer = 0
      const eye = extra('eye', t('secret.show'), document.createElement('button'))
      const turn = (open: boolean) => {
        clearTimeout(timer)
        say(open)
        eye.innerHTML = svg(open ? 'eyeOff' : 'eye')
        eye.setAttribute('aria-label', t(open ? 'secret.hide' : 'secret.show'))
        // se remasque tout seul : on ne l'oublie pas affiché
        if (open) timer = window.setTimeout(() => turn(false), 15_000)
      }
      eye.onclick = () => turn(nm.classList.contains('dots'))
    } else if (link) {
      const a = extra('open', t('common.open'), document.createElement('a')) as HTMLAnchorElement
      a.href = item.text.trim()
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
    }
    hit.onclick = () => {
      if (!copyText(item.text)) return toast(t('common.copyFailed'))
      flash(li, item.id, t('common.copied'))
      markTransferOk()
    }
    return li
  }
  if (item.clip?.image) {
    pic.src = item.clip.image.thumb
    pic.classList.add('shot')
    nm.textContent = t('ph.clip.image')
  } else {
    pic.src = fileArt(item.text)
    nm.textContent = item.text
  }
  hit.onclick = () => void takeItem(item.id, li)
  return li
}

/** Prend un fichier, ou une image copiée (il faut d'abord la demander). */
async function takeItem(id: string, li: HTMLLIElement) {
  const item = feed.get(id)
  // un deuxième appui pendant le téléchargement ne relance rien
  if (!item || downloading.has(id)) return
  downloading.add(id)
  li.classList.remove('err', 'ok')
  const sub = li.querySelector('.sb') as HTMLElement
  sub.textContent = t('ph.recv.downloading')
  try {
    let file = item.out
    if (!file && item.clip) {
      await post(`/api/phone/cliphistory/${item.clip.id}/tophone`, 'clip-tophone', { entryId: item.clip.id })
      for (let n = 0; n < 8 && !file; n++) {
        if (n) await new Promise((r) => setTimeout(r, 500))
        await pollOutbox()
        file = feed.get(id)?.out
      }
    }
    if (!file) throw new ShownError(t('ph.recv.dlFailed'))
    if (await downloadInto(file, li)) noteGot(id)
  } catch {
    li.classList.add('err')
    sub.textContent = t('ph.recv.dlFailed')
  } finally {
    downloading.delete(id)
    li.querySelector('.bar')!.classList.add('hidden')
    renderFeed()
  }
}

/** Photo que le navigateur sait montrer, d'après son nom. */
function imageType(name: string): string {
  const ext = fileKind(name).ext
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'heic' || ext === 'heif') return isIOS() ? 'image/heic' : ''
  return /^(png|gif|webp|avif)$/.test(ext) ? 'image/' + ext : ''
}

/** Télécharge et déchiffre un fichier dans sa ligne. Vrai s'il est arrivé. */
async function downloadInto(item: OutboxItem, li: HTMLLIElement): Promise<boolean> {
  const bar = li.querySelector('.bar') as HTMLElement
  const barFill = li.querySelector('.bar i') as HTMLElement
  const state = li.querySelector('.sb') as HTMLElement
  // nouvel essai après un échec : la ligne repart de zéro
  li.classList.remove('err')
  barFill.style.width = '0%'
  bar.classList.remove('hidden')
  state.textContent = t('ph.recv.downloading')
  let serverSaw = false
  let reason: 'network' | 'incomplete' | 'decrypt' | 'crypto' | 'refused' | 'busy' = 'network'
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  try {
    const r = await fetch(`/api/phone/outbox/${item.id}/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-wd-device': pair!.id },
      body: envelope('download', { itemId: item.id }),
    })
    if (!r.ok) {
      const j = (await r.json().catch(() => ({}))) as { code?: string }
      // réponse d'erreur de la route de téléchargement : le PC l'a déjà comptée
      if (typeof j.code === 'string' && DL_CODES_COUNTED.has(j.code)) serverSaw = true
      else reason = r.status === 401 || r.status === 403 ? 'refused' : r.status === 429 ? 'busy' : 'network'
    }
    if (!r.ok || !r.body) throw new ShownError(t('ph.recv.dlFailed'))
    reader = r.body.getReader()
    // file de morceaux réseau : on ne recopie JAMAIS tout l'accumulateur (l'ancien
    // code était en O(n²) et ramait sur les gros fichiers). peek/take sont en O(n).
    const queue: Uint8Array[] = []
    let queued = 0
    // morceaux déchiffrés, rangés en Blob par tranches de 64 Mo : la mémoire
    // des morceaux est rendue au fur et à mesure (avant : tout le fichier en
    // mémoire, puis une copie de plus au moment du Blob)
    let parts: Uint8Array[] = []
    let partsBytes = 0
    const blobs: Blob[] = []
    let frameIndex = 0
    let received = 0
    const total = item.size ?? 0
    const meter = new SpeedMeter()
    let lastPaint = 0
    // morceaux confiés aux Workers, dans l'ordre du fichier
    const opening: Promise<Uint8Array>[] = []
    const settle = async () => {
      const plain = await opening.shift()!
      parts.push(plain)
      partsBytes += plain.length
      received += plain.length
      if (partsBytes >= DL_BLOB_BATCH) {
        blobs.push(new Blob(parts as BlobPart[]))
        parts = []
        partsBytes = 0
      }
      const now = Date.now()
      if (total > 0 && now - lastPaint >= 250) {
        lastPaint = now
        meter.add(received)
        barFill.style.width = Math.floor((received / total) * 100) + '%'
        state.textContent = progressText(lang, received, total, meter.rate())
      }
    }
    // lit la longueur (4 o) en tête sans consommer, même si elle chevauche 2 morceaux
    const peekLen = (): number | null => {
      if (queued < 4) return null
      const b = new Uint8Array(4)
      let filled = 0
      let qi = 0
      let off = 0
      while (filled < 4) {
        const head = queue[qi]!
        const t = Math.min(head.length - off, 4 - filled)
        b.set(head.subarray(off, off + t), filled)
        filled += t
        off += t
        if (off >= head.length) {
          qi++
          off = 0
        }
      }
      return new DataView(b.buffer).getUint32(0)
    }
    // consomme et renvoie n octets de la file
    const take = (n: number): Uint8Array => {
      const out = new Uint8Array(n)
      let filled = 0
      while (filled < n) {
        const head = queue[0]!
        const t = Math.min(head.length, n - filled)
        out.set(head.subarray(0, t), filled)
        filled += t
        if (t === head.length) queue.shift()
        else queue[0] = head.subarray(t)
        queued -= t
      }
      return out
    }
    for (;;) {
      const { done, value } = await reader.read()
      if (value) {
        queue.push(value)
        queued += value.length
        for (;;) {
          const len = peekLen()
          if (len === null || queued < 4 + len) break
          take(4)
          const sealed = take(len)
          // déchiffré dans un Worker pendant que les morceaux suivants arrivent ;
          // chaque morceau garde son numéro (AAD) : un morceau déplacé, rejoué
          // ou modifié est refusé
          const job = pool.open(key!, sealed, aad('dl', `${item.id}|${frameIndex}`))
          job.catch(() => {})
          opening.push(job)
          frameIndex++
          while (opening.length >= DL_INFLIGHT) await settle()
        }
      }
      if (done) break
    }
    while (opening.length > 0) await settle()
    if (total > 0 && received !== total) {
      reason = 'incomplete'
      throw new ShownError(t('ph.recv.incomplete'))
    }
    const blob = new Blob([...blobs, ...parts] as BlobPart[], { type: item.mime || imageType(item.name ?? '') || 'application/octet-stream' })
    const url = URL.createObjectURL(blob)
    reportReceived(item.id)
    markTransferOk()
    // une photo s'ouvre à l'écran : sur iPhone, c'est de là qu'on l'enregistre
    // dans Photos (un téléchargement irait dans Fichiers)
    if (blob.type.startsWith('image/')) {
      const img = $('imgPreview') as HTMLImageElement
      img.src = url
      openSheet('imgModal')
    } else {
      const a = document.createElement('a')
      a.href = url
      a.download = item.name ?? t('hist.file')
      document.body.appendChild(a)
      a.click()
      a.remove()
      toast(t('ph.recv.fileDone'))
    }
    return true
  } catch (e) {
    // plus la peine de laisser le PC envoyer la suite
    void reader?.cancel().catch(() => {})
    if (e instanceof CryptoAuthError) reason = 'decrypt'
    else if (e instanceof CryptoPoolError) reason = 'crypto'
    // seulement nos propres phrases : jamais un message technique du
    // navigateur (« Load failed ») ou du chiffrement
    state.textContent = e instanceof ShownError ? e.message : t('ph.recv.dlFailed')
    li.classList.add('err')
    if (!serverSaw) reportFail('pc_to_phone', item.mime, reason, item.id)
    return false
  }
}

function setOffline(off: boolean) {
  if (off === offline) return
  offline = off
  renderState()
}

async function pollOutbox() {
  if (!hello || document.hidden) return
  try {
    const res = await post<{ items?: OutboxItem[]; mask?: boolean; unchanged?: boolean; v?: string; quota?: { left?: unknown; limit?: unknown; price?: unknown } }>(
      '/api/phone/outbox',
      'outbox',
      outboxList.request()
    )
    if (typeof res.mask === 'boolean') maskSecrets = res.mask
    if (outboxList.accept(res, () => res.items ?? [])) renderFeed()
    setOffline(false)
    // fichiers en attente de la limite du jour : plus de limite (Pro débloqué
    // sur le PC) ou des places à nouveau (lendemain) -> ils repartent
    if (parked.length > 0 && !sending) {
      const left = res.quota ? Number(res.quota.left) : Infinity
      if (left > 0) resumeParked()
    }
  } catch {
    setOffline(true)
  }
}

async function pollClipHistory() {
  if (!hello || document.hidden) return
  try {
    const res = await post<{ items?: ClipEntry[]; enabled?: boolean; shared?: boolean; mask?: boolean; me?: string; unchanged?: boolean; v?: string }>(
      '/api/phone/cliphistory',
      'cliphistory',
      clipList.request()
    )
    if (typeof res.mask === 'boolean') maskSecrets = res.mask
    if (clipList.accept(res, () => ({ items: res.items ?? [], enabled: res.enabled !== false, shared: res.shared !== false, me: typeof res.me === 'string' ? res.me : '' }))) renderFeed()
  } catch {
    // silencieux : l'autre liste dit déjà si l'ordinateur répond
  }
}

function poll() {
  void pollOutbox()
  void pollClipHistory()
}

function startPolling() {
  poll()
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = window.setInterval(poll, 6000)
}

// ---------- test de vitesse ----------
// Le réseau seul dans chaque sens (octets aléatoires, aucun fichier), puis la
// vitesse de chiffrement de ce téléphone, puis comment le PC est relié. Le
// verdict dit en mots simples qui freine et quoi faire (speedverdict.ts).

const SPEED_MS = 4000
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** octets/s du PC vers le téléphone, mesurés pendant ~4 s */
async function measureDown(): Promise<number> {
  const r = await fetch('/api/phone/speedtest/down', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wd-device': pair!.id },
    body: envelope('speedtest-down', { bytes: 64 * 1024 * 1024 }),
  })
  if (!r.ok || !r.body) throw new Error('down ' + r.status)
  const reader = r.body.getReader()
  let got = 0
  let t0 = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (value) {
      // le chrono part au premier octet : l'attente de la réponse n'est pas du débit
      if (!t0) t0 = performance.now()
      else got += value.length
    }
    if (done) break
    if (t0 && performance.now() - t0 > SPEED_MS) {
      void reader.cancel().catch(() => {})
      break
    }
  }
  const ms = performance.now() - t0
  if (!t0 || ms <= 0) throw new Error('down vide')
  return (got * 1000) / ms
}

/** octets/s du téléphone vers le PC : morceaux de 2 Mo, 3 à la fois, ~4 s */
async function measureUp(): Promise<number> {
  const PIECE = 2 * 1024 * 1024
  const body = new Uint8Array(PIECE)
  let sent = 0
  const t0 = performance.now()
  const lane = async () => {
    while (performance.now() - t0 < SPEED_MS && sent < 96 * 1024 * 1024) {
      const auth = sealJSON(key!, { bytes: PIECE, ts: Date.now(), jti: jti() }, aad('speedtest-up'))
      const r = await fetch('/api/phone/speedtest/up', {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-wd-device': pair!.id, 'x-wd-auth': auth },
        body: body as unknown as BodyInit,
      })
      if (!r.ok) throw new Error('up ' + r.status)
      await r.arrayBuffer()
      sent += PIECE
    }
  }
  await Promise.all([lane(), lane(), lane()])
  return (sent * 1000) / (performance.now() - t0)
}

/** octets/s que ce téléphone chiffre, avec tous ses Workers */
async function measureCrypto(): Promise<number> {
  const k = rand32()
  const PIECE = 4 * 1024 * 1024
  // mise en route (démarrage des Workers, compilation) hors chrono
  await Promise.all([0, 1, 2, 3].map(() => pool.seal(k, new Uint8Array(64 * 1024), 'speedtest')))
  let done = 0
  const t0 = performance.now()
  const lane = async () => {
    while (performance.now() - t0 < 2500 && done < 64 * 1024 * 1024) {
      await pool.seal(k, new Uint8Array(PIECE), 'speedtest')
      done += PIECE
    }
  }
  await Promise.all([lane(), lane(), lane(), lane()])
  return (done * 1000) / (performance.now() - t0)
}

function rand32(): Uint8Array {
  const b = new Uint8Array(32)
  crypto.getRandomValues(b)
  return b
}

let speedRunning = false
async function runSpeedTest() {
  if (speedRunning || !hello) return
  speedRunning = true
  const out = $('speedResult')
  const btn = $('btnSpeedStart') as unknown as HTMLButtonElement
  btn.disabled = true
  const step = (key: string) => {
    out.innerHTML = ''
    const p = document.createElement('p')
    p.textContent = t(key)
    out.appendChild(p)
  }
  try {
    step('st.running.down')
    const down = await measureDown()
    await sleepMs(200)
    step('st.running.up')
    const up = await measureUp()
    step('st.running.crypto')
    const cryptoRate = await measureCrypto()
    step('st.running.pc')
    const pc = await post<{ link?: PcLink }>('/api/phone/speedtest/pc', 'speedtest-pc', {})
      .then((r) => r.link ?? null)
      .catch(() => null)
    const facts = { down, up, crypto: cryptoRate, noWasm: typeof WebAssembly !== 'object', ios: isIOS(), pc }
    out.innerHTML = ''
    for (const line of speedVerdict(lang, facts)) {
      const p = document.createElement('p')
      p.textContent = line.text
      if (line.strong) p.className = 'verdict'
      out.appendChild(p)
    }
    btn.textContent = t('st.again')
  } catch {
    step('st.failed')
  } finally {
    btn.disabled = false
    speedRunning = false
  }
}

function openSpeedSheet() {
  $('speedIntro').textContent = t('st.intro', { name: hello?.desktopName ?? '' })
  openSheet('speedSheet')
}

// ---------- un conseil à la fois ----------

/** Navigateur enfermé dans une autre app (Google, Instagram…) : sur iPhone, il
 *  n'enregistre pas les fichiers comme Safari et oublie la liaison. */
const inAppBrowser = () => /\bGSA\/|FBAN|FBAV|Instagram|musical_ly|BytedanceWebview|Line\/|Snapchat|LinkedInApp|Pinterest/i.test(navigator.userAgent)

interface Tip {
  id: string
  art: string
  text: string
  go: string
  href?: string
  act?: () => void
}

function pickTip(): Tip | null {
  const closed = (id: string) => localStorage.getItem(TIP_KEY + id) === '1'
  const ios = /iPhone|iPod/.test(navigator.userAgent)
  if (ios && inAppBrowser() && pair && !closed('safari')) {
    const frag = `${pair.id}.${pair.keyB64}${pair.instanceId ? '.' + pair.instanceId : ''}`
    return { id: 'safari', art: '/assets/art/ios.webp', text: t('ph.tip.safari'), go: t('common.open'), href: `x-safari-http://${location.host}/s/#${frag}` }
  }
  const store = ios ? hello?.apps?.ios : platformLabel().platform === 'android' ? hello?.apps?.android : null
  if (store && /^https:\/\/(apps\.apple|play\.google)\.com\//.test(store) && !closed('app'))
    return { id: 'app', art: '/assets/icon-192.png', text: t('ph.tip.app'), go: t('ph.tip.appGo'), href: store }
  const install = shouldSuggestInstall({
    standalone: isStandalone(),
    dismissed: localStorage.getItem(INSTALL_KEY) === '1',
    firstTransferDone: localStorage.getItem(FIRST_OK_KEY) === '1',
  })
  if (install && platformLabel().platform !== 'web' && !inAppBrowser())
    return { id: 'install', art: '/assets/icon-192.png', text: t('ph.tip.install'), go: t('home.add'), act: openInstall }
  return null
}

function renderTip() {
  const tip = pickTip()
  $('tip').classList.toggle('hidden', !tip)
  if (!tip) return
  ;($('tipArt') as HTMLImageElement).src = tip.art
  $('tipText').textContent = tip.text
  const go = $('tipGo') as HTMLAnchorElement
  go.textContent = tip.go
  if (tip.href) go.href = tip.href
  else go.removeAttribute('href')
  go.onclick = tip.act ?? null
  $('tipClose').onclick = () => {
    localStorage.setItem(tip.id === 'install' ? INSTALL_KEY : TIP_KEY + tip.id, '1')
    renderTip()
  }
}

function openInstall() {
  closeSheets()
  // Android : le navigateur propose lui-même l'installation quand il le peut
  if (installPrompt) {
    const p = installPrompt
    installPrompt = null
    void p.prompt().catch(() => {})
    void p.userChoice
      ?.then((c) => {
        if (c?.outcome !== 'accepted') return
        localStorage.setItem(INSTALL_KEY, '1')
        renderTip()
      })
      .catch(() => {})
    return
  }
  $('installSteps').textContent = t(isIOS() ? 'ph.install.ios' : 'ph.install.android')
  openSheet('installSheet')
}

// ---------- feuilles ----------

function closeImg() {
  const img = $('imgPreview') as HTMLImageElement
  if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src)
  img.removeAttribute('src')
}
/** La feuille se pose à la hauteur où en est la page. Un élément « fixed »
 *  s'arrête au-dessus de la barre flottante de Safari, et laisse un vide. */
function openSheet(id: string) {
  const s = $(id)
  s.style.top = `${Math.max(0, window.scrollY)}px`
  s.classList.remove('hidden')
  document.documentElement.classList.add('sheeted')
}
function closeSheets() {
  document.documentElement.classList.remove('sheeted')
  for (const s of document.querySelectorAll('.sheet:not(.hidden)')) {
    s.classList.add('hidden')
    if (s.id === 'imgModal') closeImg()
  }
}

/** Écrire un texte : la feuille occupe exactement ce que le clavier laisse. */
function fitWrite() {
  const s = $('textSheet')
  const v = window.visualViewport
  if (!v || s.classList.contains('hidden')) return
  s.style.top = `${Math.max(0, v.pageTop)}px`
  s.style.setProperty('--room', `${Math.round(v.height)}px`)
}

// ---------- onglets ----------

type Tab = 'send' | 'recv' | 'set'
let tab: Tab = 'send'
/** Dernier élément vu dans « Reçus » : au-delà, une pastille sur l'onglet. */
let seenTs = localStorage.getItem(SEEN_KEY) ?? ''

function openTab(next: Tab) {
  closeSheets()
  tab = next
  for (const p of document.querySelectorAll<HTMLElement>('[data-pane]')) p.classList.toggle('hidden', p.dataset.pane !== tab)
  for (const b of document.querySelectorAll<HTMLElement>('[data-tab]')) {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  window.scrollTo(0, 0)
  paintNew()
}

/** La pastille ne signale que ce qui vient de l'ordinateur depuis la dernière
 *  visite, pas ce qui attendait à la première ouverture. */
function paintNew() {
  const last = [...feed.values()].reduce((a, i) => (i.ts > a ? i.ts : a), '')
  if (!seenTs && !(outboxList.data && clipList.data)) return
  if (last && (tab === 'recv' || !seenTs) && last > seenTs) {
    seenTs = last
    localStorage.setItem(SEEN_KEY, last)
  }
  $('tabNew').classList.toggle('hidden', !last || last <= seenTs)
}

// ---------- appairage par code ----------

let codeBusy = false

/** Appairage reçu (code, lien collé) : il devient celui de ce téléphone. */
function adoptPairing(p: Pairing) {
  pair = p
  notePairingSource(p)
  localStorage.setItem(PAIR_KEY, JSON.stringify(p))
  key = b64uToBytes(p.keyB64)
  show('scan')
  void connect()
}

/** Ce qui a été tapé ou collé sous « code » : six chiffres, ou un lien. */
async function submitPairInput(raw: string) {
  const msg = $('pairCodeMsg')
  const fail = (text: string) => {
    msg.textContent = text
    msg.classList.add('bad')
  }
  const digits = raw.replace(/[\s.-]/g, '')
  if (!/^\d{6}$/.test(digits)) {
    const p = parseToken((raw.includes('#') ? raw.slice(raw.indexOf('#') + 1) : raw).replace(/^i\./, ''))
    if (p) adoptPairing(p)
    else fail(t('ph.code.invalid'))
    return
  }
  if (codeBusy) return
  codeBusy = true
  const btn = $('btnPastePair') as unknown as HTMLButtonElement
  btn.disabled = true
  msg.classList.remove('bad')
  msg.textContent = t('ph.code.checking')
  try {
    adoptPairing(await pairByCode(digits))
  } catch (e) {
    const status = (e as ApiFail).status
    fail(status === 404 ? t('ph.code.wrong') : status === 429 ? t('ph.code.tooMany') : t('ph.err.notFound'))
  } finally {
    codeBusy = false
    btn.disabled = false
  }
}

/** Échange X25519 + code avec le PC (voir codepair.ts) : l'appairage arrive
 *  chiffré, jamais en clair sur le wifi. */
async function pairByCode(code: string): Promise<Pairing> {
  const priv = x25519.utils.randomPrivateKey()
  const pub = bytesToB64u(x25519.getPublicKey(priv))
  const r = await fetch('/api/pair/code', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, pub }),
  })
  if (!r.ok) throw new ApiFail('pair code', r.status)
  const j = (await r.json()) as { pub?: string; p?: string }
  if (typeof j.pub !== 'string' || typeof j.p !== 'string') throw new ApiFail('pair code', 500)
  const shared = x25519.getSharedSecret(priv, b64uToBytes(j.pub))
  const label = new TextEncoder().encode(`flitdrop-codepair-v1|${code}|${pub}|${j.pub}|`)
  const buf = new Uint8Array(label.length + shared.length)
  buf.set(label, 0)
  buf.set(shared, label.length)
  const p = openJSON<Pairing>(sha256(buf), j.p, 'wd1|codepair')
  if (!p?.id || !p?.keyB64) throw new ApiFail('pair code', 500)
  return p.instanceId ? { id: p.id, keyB64: p.keyB64, instanceId: p.instanceId } : { id: p.id, keyB64: p.keyB64 }
}

// ---------- interactions ----------

function initUI() {
  // --- envoyer
  const files = $('filepick') as unknown as HTMLInputElement
  const photos = $('photopick') as unknown as HTMLInputElement
  for (const input of [files, photos])
    input.onchange = () => {
      const list = [...(input.files ?? [])]
      input.value = ''
      if (!list.length) return
      // trois envols au plus : on comprend, sans feu d'artifice
      const shown = list.slice(0, 3)
      shown.forEach((f, i) => fly(fileArt(f.name), $('btnPick'), i * 110))
      void sendFiles(list)
    }
  const queue = $('sendQueue')
  new MutationObserver(() => $('pane-send').classList.toggle('busy', queue.childElementCount > 0)).observe(queue, { childList: true })
  const android = platformLabel().platform === 'android'
  $('btnPick').onclick = () => (android ? openSheet('pickSheet') : files.click())
  $('btnPhotos').onclick = () => {
    closeSheets()
    photos.click()
  }
  $('btnFiles').onclick = () => {
    closeSheets()
    files.click()
  }

  // --- un texte
  const txt = $('txtInput') as unknown as HTMLTextAreaElement
  const btnSend = $('btnSendText') as unknown as HTMLButtonElement
  txt.oninput = () => (btnSend.disabled = !txt.value.trim())
  $('btnText').onclick = () => {
    openSheet('textSheet')
    fitWrite()
    txt.focus()
  }
  window.visualViewport?.addEventListener('resize', fitWrite)
  window.visualViewport?.addEventListener('scroll', fitWrite)
  btnSend.onclick = async () => {
    const value = txt.value.trim()
    if (!value) return
    // au-delà d'1 Mo, le PC refuse : on le dit tout de suite, avec la sortie
    if (new TextEncoder().encode(value).length > 1024 * 1024) return toast(t('ph.text.tooLong'))
    btnSend.disabled = true
    try {
      await post('/api/phone/text', 'text', { text: value, mode: 'clip' })
      txt.value = ''
      txt.blur()
      closeSheets()
      fly(`/assets/art/${LINK.test(value) ? 'f-link' : 'f-text'}.webp`, $('btnText'))
      say(t('ph.text.done'))
      markTransferOk()
    } catch (e) {
      btnSend.disabled = false
      toast(errText(e))
    }
  }

  // --- la liste
  for (const b of document.querySelectorAll<HTMLElement>('.chip'))
    b.onclick = () => {
      feedKind = b.dataset.kind as FeedKind
      feedMax = FEED_STEP
      renderFeed()
    }
  $('btnMore').onclick = () => {
    feedMax += FEED_STEP
    renderFeed()
  }

  // --- feuilles : toucher à côté, ou Échap, referme
  for (const s of document.querySelectorAll<HTMLElement>('.sheet'))
    s.onclick = (e) => {
      if (e.target === s || (e.target as Element).closest('[data-close]')) closeSheets()
    }
  $('btnCloseImg').onclick = closeSheets
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSheets()
  })

  $('btnRetry').onclick = () => {
    show('scan')
    // plus d'appairage (code expiré sans appairage d'avant) : on rescanne
    if (!pair || !key) return
    void connect()
  }
  $('btnForget').onclick = forget
  // deux appuis : on ne perd pas sa liaison d'un doigt qui glisse
  const bye = $('btnForget2')
  let sure = 0
  bye.onclick = () => {
    if (sure) return forget()
    bye.textContent = t('ph.forget.sure')
    sure = window.setTimeout(() => {
      sure = 0
      bye.textContent = t('ph.err.forget')
    }, 4000)
  }
  $('btnInstall').classList.toggle('hidden', isStandalone() || inAppBrowser() || platformLabel().platform === 'web')
  for (const b of document.querySelectorAll<HTMLElement>('[data-tab]')) b.onclick = () => openTab(b.dataset.tab as Tab)
  $('btnInstall').onclick = openInstall
  $('btnSpeed').onclick = openSpeedSheet
  $('btnSpeedStart').onclick = () => void runSpeedTest()

  const themeSel = $('setPhoneTheme') as unknown as HTMLSelectElement
  themeSel.value = localStorage.getItem(THEME_KEY) || 'system'
  themeSel.onchange = () => {
    if (themeSel.value === 'system') localStorage.removeItem(THEME_KEY)
    else localStorage.setItem(THEME_KEY, themeSel.value)
    applyPhoneTheme()
  }
  // langue : Auto / Français / English, bascule en direct
  const langSel = $('setPhoneLang') as unknown as HTMLSelectElement
  langSel.value = localStorage.getItem(LANG_KEY) || 'auto'
  langSel.onchange = () => {
    if (langSel.value === 'auto') localStorage.removeItem(LANG_KEY)
    else localStorage.setItem(LANG_KEY, langSel.value)
    lang = resolveLang(localStorage.getItem(LANG_KEY) || undefined, langFrom(navigator.language))
    applyI18n(lang)
    if (hello) $('menuInfo').textContent = t('ph.menuInfo', { name: hello.desktopName })
    // tout ce qui est écrit par la page est redit dans la nouvelle langue
    renderState()
    renderFeed()
    renderTip()
    renderLimitNote()
    for (const p of parked) p.ui.state.textContent = t('ph.limit.row')
  }

  // code à 6 chiffres (ou lien d'appairage collé) : seul moyen depuis l'icône
  // de l'écran d'accueil, qui ne peut pas scanner. Six chiffres tapés : on se
  // connecte tout de suite, sans toucher de bouton.
  const codeInput = $('pastePairInput') as unknown as HTMLInputElement
  const codeForm = $('scanPaste') as unknown as HTMLFormElement
  codeForm.onsubmit = (ev) => {
    ev.preventDefault()
    void submitPairInput(codeInput.value)
  }
  codeInput.oninput = () => {
    $('pairCodeMsg').textContent = ''
    $('pairCodeMsg').classList.remove('bad')
    if (/^\s*\d{3}[\s.-]?\d{3}\s*$/.test(codeInput.value)) void submitPairInput(codeInput.value)
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && hello) poll()
  })

  // Android (Chrome) : on garde la proposition d'installation pour le bouton
  // « Ajouter », proposé seulement après un premier transfert réussi
  window.addEventListener('beforeinstallprompt', (ev) => {
    ev.preventDefault()
    installPrompt = ev as unknown as typeof installPrompt
  })
}

// ---------- démarrage ----------

applyI18n(lang)
applyPhoneTheme()
addManifest()
paintPc()
initUI()
pair = loadPairing()
if (!pair) {
  // pas encore appairé : QR code, ou code à 6 chiffres (seul moyen depuis
  // l'icône de l'écran d'accueil, qui ne peut pas scanner)
  if (isStandalone()) $('scanLead').textContent = t('ph.scan.leadCode')
  show('scan')
} else {
  key = b64uToBytes(pair.keyB64)
  // ordinateur éteint au moment de l'ajout : l'icône part quand même reliée
  if (!freshPairing) keepIconLink()
  void connect()
}
