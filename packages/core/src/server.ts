import express from 'express'
import type { Request, Response, NextFunction } from 'express'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import QRCode from 'qrcode'

import {
  PRODUCT_NAME,
  VERSION,
  PROTOCOL_TAG,
  CHUNK_SIZE,
  MAX_CHUNK_BODY,
  MAX_TEXT_BYTES,
  PENDING_PAIRING_TTL_MS,
  DEVICE_MAX_IDLE_MS,
  DEFAULT_PORT,
  FIREWALL_CHECK_AFTER_MS,
} from './constants.js'
import { loadConfig, saveConfig, flitdropHome, clampInt, defaultDownloadDir, existing, receptionFolder, tryFolder, type Config } from './config.js'
import { DeviceStore, type Device } from './pairing.js'
import { PairCodes, pcHandshake, normalizeCode, formatCode, CODEPAIR_AAD } from './codepair.js'
import { History } from './history.js'
import { Outbox } from './outbox.js'
import { Hub } from './events.js'
import { TransferManager, ApiError } from './transfers.js'
import { NonceCache, openFreshJSON, sealJSON, randomToken } from './crypto.js'
import { freePart, sealFromFile, stopSealPool } from './sealpool.js'
import { createClipboardText, type ClipboardTextBackend } from './clip.js'
import { ClipHistory, CLIP_MAX_ITEMS } from './cliphistory.js'
import { secretKind } from './secrets.js'
import { TransferActivity } from './activity.js'
import { NEWS_URL, NewsFeed, TIPS, dayKey, newsLink, pickNews, pickTip } from './notes.js'
import { HOST_ACTIONS, type HostAction, type HostPatch, type HostState } from './host.js'
import { repairProfiles, type FirewallStatus, type RepairResult } from './firewall.js'
import { PeerClient, PeerError, claimCode, cleanHosts, cleanPeerLink, isLanHost, type PeerLink, type SendMemo } from './peer.js'
import { Discovery } from './discovery.js'
import { zipFolder } from './zip.js'
import { saveMultipartFiles } from './uploads.js'
import { markFromOutside } from './quarantine.js'
import { pcLink, type PcLink } from './wifi.js'
import { Telemetry, UI_EVENTS, kindOf, type TelemetryOptions, type Direction, type Kind } from './telemetry.js'
import { answerRating, countTransfer, ratingDue } from './rating.js'
import { t as tr, tp, resolveLang, langFrom, acceptLang } from './i18n.js'
import { License, FREE_CLIP_TEXTS, SUPPORT_MAILTO, FEEDBACK_MAILTO, monthFolder, photoDate, isMedia, type CheckoutWhere, type TokenEnv } from './license.js'
import { defaultMarkStore, fileMarkStore, type MarkStore } from './machineid.js'
import {
  b64u,
  isLoopback,
  localIPv4s,
  moduleDir,
  opensDirectly,
  parseCookies,
  reserveUniquePath,
  revealCommand,
  systemOpener,
  sanitizeFilename,
  timingSafeEqualStr,
} from './util.js'

// ré-exporté pour l'app Electron (main.cjs) : tray, notifications, dialogue.
export { t, resolveLang, langFrom } from './i18n.js'
export { ClipboardWatcher, isConcealedClipboard } from './clipwatch.js'
export { TransferActivity, type TransferActivityState } from './activity.js'
export {
  TransferKeepAwake,
  checkMacUpdate,
  macDownloadArch,
  MacUpdateWatch,
  MAC_RELEASE_PAGE,
  linuxAutostartFile,
  linuxExecTarget,
  isLinuxAutostart,
  setLinuxAutostart,
  refreshLinuxAutostart,
  followRenamedAppImage,
  reviewUrl,
  type HostState,
  type HostAction,
  panelSpot,
  ArrivalNotices,
} from './host.js'
export { syncShellMenu, parseShareArgs, writeFinderList, takeFinderJobs, ANY_DEVICE, type MenuTarget, type ShellMenuOptions } from './shellmenu.js'
export { checkWindowsFirewall, repairWindowsFirewall, type FirewallStatus, type RepairResult } from './firewall.js'
export { License, type Plan, type ProState } from './license.js'

// réglages dont le NOM (jamais la valeur) peut remonter dans settings_changed
const SETTINGS_KEYS = [
  'deviceName',
  'downloadDir',
  'maxFileMB',
  'requireApproval',
  'clipboardAutoPush',
  'clipHistoryEnabled',
  'clipHistoryMaxItems',
  'clipMaskSecrets',
  'clipSkipSecrets',
  'clipHistoryMaxDays',
  'theme',
  'skin',
  'lang',
  'shortcutsEnabled',
  'autoUpdate',
  'basicStats',
  'telemetryConsent',
  'sortPhotosByMonth',
  'openOnReceive',
  'showInDock',
] as const

/** Ports essayés dans l'ordre : le port mémorisé, puis des ports fixes
 *  voisins du port par défaut (retrouvés d'un lancement à l'autre même si la
 *  config est perdue), puis 0 (port libre choisi par le système). Un port
 *  imposé à 0 (tests) donne directement un port libre. */
export function portCandidates(wanted: number): number[] {
  if (wanted === 0) return [0]
  const out = [wanted]
  for (let p = DEFAULT_PORT; p <= DEFAULT_PORT + 10; p++) if (!out.includes(p)) out.push(p)
  out.push(0)
  return out
}

/** Nom du PC pour l'icône du téléphone : sans caractères de contrôle ni de
 *  mise en forme, espaces resserrés, court (l'écran d'accueil coupe vite). */
export function iconPcName(name: string): string {
  const clean = [...String(name ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()]
  const short = clean.length > 20 ? clean.slice(0, 19).join('').trimEnd() + '…' : clean.join('')
  return short || 'PC'
}

/** Nom de l'icône et de la page : « Flitdrop · <PC> ». */
export function phoneAppTitle(pcName: string): string {
  return `${PRODUCT_NAME} · ${iconPcName(pcName)}`
}

const escapeHtml = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** Page du téléphone avec le nom du PC (titre et nom de l'icône iPhone). */
export function phonePageHtml(html: string, pcName: string): string {
  const title = escapeHtml(phoneAppTitle(pcName))
  // fonctions de remplacement : un « $ » dans le nom du PC reste un « $ »
  return html
    .replace(/(<meta name="apple-mobile-web-app-title" content=")[^"]*(")/, (_m, a: string, b: string) => a + title + b)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
}

/** Manifeste du téléphone avec le nom du PC (icône Android). */
export function phoneManifest(raw: string, pcName: string): string {
  const m = JSON.parse(raw) as Record<string, unknown>
  const title = phoneAppTitle(pcName)
  m.name = title
  m.short_name = title
  return JSON.stringify(m, null, 2)
}

/** Code HTTP d'une erreur : celui d'une ApiError, sinon 500. Une erreur du
 *  disque porte un code texte (ENAMETOOLONG, EACCES…) que res.status refuse
 *  en levant une exception : la requête restait pendue, et le serveur en
 *  ligne de commande s'arrêtait. */
function httpStatus(code: unknown): number {
  return typeof code === 'number' && code >= 400 && code <= 599 ? code : 500
}

/** Requête de la page du PC : hôte de bouclage, et ni le navigateur ni
 *  l'origine ne disent qu'elle vient d'un autre site. */
export function looksLikeFlitdropSecret(text: string): boolean {
  const t = text.trim()
  return /\/s\/#(?:i\.)?[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{40,}/.test(t) || /\/api\/shortcut\/[a-z]+\?(?:[^ ]*&)?t=[A-Za-z0-9_-]{16,}/.test(t) || /[?&]t=[A-Za-z0-9_-]{20,}/.test(t) && /:\d{2,5}\//.test(t)
}

export function sameSiteOk(h: import('node:http').IncomingHttpHeaders): boolean {
  const host = String(h.host ?? '').toLowerCase()
  if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) return false
  const site = String(h['sec-fetch-site'] ?? '')
  if (site && site !== 'same-origin' && site !== 'none') return false
  const origin = h.origin
  if (typeof origin === 'string' && origin !== 'null') {
    try {
      if (new URL(origin).host.toLowerCase() !== host) return false
    } catch {
      return false
    }
  }
  return true
}

const MAX_CONNECTIONS_PER_IP = 48
const PORT_WAIT_MS = 3000

const PUBLIC_DIR = path.join(moduleDir(import.meta.url), '..', 'public')
const ADMIN_COOKIE = 'wd_admin'

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src blob:",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
].join('; ')

// Variante pour la page du PC (loopback + jeton) : seules les vignettes YouTube
// des liens copiés sont chargées de l'extérieur (une adresse d'image quelconque
// dans le presse-papiers ne l'est jamais) ; WebSocket vers ce PC seulement.
const CSP_ADMIN = CSP.replace("img-src 'self' data: blob:", "img-src 'self' data: blob: https://i.ytimg.com").replace(
  "connect-src 'self' ws: wss:",
  "connect-src 'self' ws://127.0.0.1:* ws://localhost:*"
).replace('media-src blob:', "media-src 'self' blob:")

// La page d'aperçu : par-dessus la fenêtre quand il n'y a pas d'app de bureau
const CSP_VIEWER = CSP_ADMIN.replace("frame-ancestors 'none'", "frame-ancestors 'self'")

// Aperçu d'un fichier reçu, servi à la seule page du PC : rien ne s'y exécute
// et rien n'en sort, quel que soit son contenu.
const CSP_PREVIEW = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; object-src 'self'; frame-ancestors 'self'"
const PREVIEW_TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg',
  pdf: 'application/pdf',
}
const PREVIEW_TEXT = /\.(txt|md|csv|log|json|xml|ya?ml|ini|srt|html?|css|js|ts|tsx|jsx|py|sh|c|h|cpp|java|kt|swift|go|rs|php|rb|sql)$/i
const PREVIEW_TEXT_MAX = 256 * 1024
// copies envoyées avec l'état à chaque rafraîchissement ; le reste à part
const CLIP_IN_STATE = 60
// image copiée qui se colle sur un autre ordinateur : une capture 4K tient
const MAX_CLIP_IMAGE = 16 * 1024 * 1024

// Le Worker de chiffrement du téléphone (cw.js) compile son module
// WebAssembly : lui seul reçoit 'wasm-unsafe-eval' (compiler du WebAssembly,
// jamais évaluer du JavaScript). La page elle-même garde la règle stricte.
export const PHONE_CRYPTO_WORKER = '/s/cw.js'
const CSP_WORKER = CSP.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")

// Fonctions de cette version que la page du téléphone peut utiliser (annoncées
// au hello) : une page plus ancienne les ignore, une page plus récente ne les
// propose pas à un PC qui ne les annonce pas.
// 'resume' : un envoi coupé reprend, même après un redémarrage du PC (meta.resume).
// 'dlresume' : un téléchargement reprend à la trame `from`, vérifié par `tag`.
// 'clipimg' : un ordinateur relié reçoit aussi les images copiées.
const PHONE_FEATURES = ['speedtest', 'peer', 'resume', 'dlresume', 'clipimg']
// trames du téléchargement : toutes de cette taille de clair, sauf la dernière
const DL_FRAME = 4 * 1024 * 1024
// trames lues et chiffrées d'avance, et trames confiées d'avance au réseau
const DL_AHEAD = 4
const DL_QUEUED = 2
// test de vitesse : octets aléatoires, bornés
const SPEEDTEST_DOWN_MAX = 64 * 1024 * 1024
const SPEEDTEST_UP_MAX = 8 * 1024 * 1024

export interface StartOptions {
  port?: number
  home?: string
  quiet?: boolean
  disableClipboard?: boolean
  // fourni par l'app de bureau : le presse-papiers contient-il un secret
  // marqué par un gestionnaire de mots de passe (voir isConcealedClipboard) ?
  // Un tel contenu n'est jamais envoyé aux téléphones.
  clipboardConcealed?: () => boolean
  // fourni par l'app de bureau (Electron) pour recopier une image de
  // l'historique dans le presse-papiers du système.
  writeImageToClipboard?: (png: Buffer) => void
  // fourni par l'app de bureau : lecture et écriture du texte par Electron,
  // sans lancer pbpaste ou PowerShell à chaque vérification.
  clipboardText?: ClipboardTextBackend
  // l'app de bureau fait tourner UNE seule surveillance (texte et images) et
  // appelle pollClipboard() elle-même : le coeur ne lance pas sa minuterie.
  manualClipboardPoll?: boolean
  // lecture du lien réseau du PC pour le test de vitesse (tests : sans lancer
  // system_profiler ni netsh)
  pcLink?: (localAddress: string | undefined) => Promise<PcLink>
  // prévenu après chaque enregistrement des réglages (l'app de bureau réveille
  // sa surveillance du presse-papiers quand une fonction est rallumée)
  onSettingsChanged?: () => void
  // fourni par l'app de bureau : la page demande une action du système
  // (ouvrir le .dmg d'une nouvelle version, les réglages de démarrage de macOS)
  onHostAction?: (action: HostAction) => void
  // fourni par l'app de bureau uniquement : version, canal d'installation et
  // langue du système. Sans lui (CLI, tests), la télémétrie reste éteinte.
  telemetry?: TelemetryOptions
  // fourni par l'app de bureau : lancement à l'ouverture de session (lu et
  // réglé dans le système). Sans lui (CLI, tests), la page ne le propose pas.
  autostart?: { get: () => boolean; set: (on: boolean) => void }
  // fourni par l'app de bureau sous Windows : vérification du pare-feu pour
  // l'adresse du QR code, et réparation (demande des droits administrateur).
  // Sans lui (Mac, Linux, CLI, tests), rien ne tourne et la page ne montre rien.
  firewall?: {
    check: (ip: string | undefined) => Promise<FirewallStatus | null>
    /** `status` : la dernière vérification (la règle suit son réseau) */
    repair: (status: FirewallStatus) => Promise<RepairResult>
    /** QR visible depuis au moins ce délai avant la vérification (45 s ; tests) */
    afterMs?: number
  }
  // fourni par l'app de bureau : Flitdrop Pro (licence, essai, limite du
  // jour, voir license.ts). Sans lui (ligne de commande, tests), le mode
  // payant reste coupé et rien ne part sur le réseau, sauf racine des
  // licences imposée (FLITDROP_LICENSE_BASE, développement).
  license?: {
    /** dossier de données de l'app Electron (deuxième emplacement de l'essai) */
    userDataDir?: string
    /** langue du système (devise des prix affichés) */
    systemLocale?: string
    /** variables FLITDROP_LICENSE_* acceptées (app non empaquetée seulement) :
     *  FLITDROP_LICENSE_BASE (racine des licences, page d'achat comprise),
     *  FLITDROP_LICENSE_PUBLIC_KEY (clé du bac à sable : jetons « sandbox »),
     *  FLITDROP_LICENSE_ENV, FLITDROP_LICENSE_MARK_FILE, et l'ancien
     *  FLITDROP_LICENSE_CONFIG_URL */
    allowEnvOverride?: boolean
    // injectables pour les tests
    baseUrl?: string
    configUrl?: string
    fetchImpl?: typeof fetch
    now?: () => number
    publicKey?: string
    tokenEnv?: TokenEnv
    machineId?: () => Promise<string | null>
    hostFingerprint?: () => string
    machineRetryMs?: number[]
    markStore?: MarkStore
    buildDefault?: boolean
  }
  // fourni par l'app de bureau : ouvre une adresse dans le navigateur du
  // système (shell.openExternal). Sans lui : open, explorer ou xdg-open.
  openExternal?: (url: string) => void
  /** App de bureau : ouvre un lien http(s) copié (historique du presse-papiers)
   *  avec l'ouvreur d'Electron. Sans lui : programme du système, chemin absolu. */
  openLink?: (url: string) => void
  /** App de bureau : sélecteur de dossier du système ; null si annulé. */
  pickFolder?: (current: string) => Promise<string | null>
  /** App de bureau : ouvre un dossier (shell.openPath). */
  openPath?: (dir: string) => void
  /** App de bureau : ouvre le dossier d'un fichier, le fichier sélectionné
   *  (shell.showItemInFolder). */
  revealPath?: (file: string) => void
  /** App de bureau : aperçu du système (Coup d'œil sur Mac) d'un fichier reçu. */
  previewPath?: (file: string, name: string) => void
  /** adresse des nouvelles (essais) ; par défaut celle du site, dans l'app de bureau */
  newsUrl?: string
  /** App de bureau (Windows, Linux) : ouvre l'aperçu dans sa propre grande
   *  fenêtre. `page` : adresse locale, jeton exclu. */
  openViewer?: (page: string) => void
  /** App de bureau : tout ce qui est annoncé à la fenêtre, pour les
   *  notifications d'arrivée. */
  onEvent?: (type: string, data: unknown) => void
  /** App de bureau : cherche les autres ordinateurs Flitdrop du réseau
   *  (mDNS), seulement pendant un ajout ou quand un ordinateur est relié. */
  discovery?: boolean
  /** App de bureau : la liste des appareils a changé (menus du clic droit). */
  onDevicesChanged?: () => void
  /** App de bureau : miniature PNG d'une photo ou d'une vidéo reçue
   *  (nativeImage.createThumbnailFromPath : HEIC, vidéos), ou null. */
  thumbnail?: (file: string, size: number) => Promise<Buffer | null>
}

export interface RunningServer {
  port: number
  adminToken: string
  cfg: Config
  home: string
  adminUrl: string
  /** Met des fichiers locaux à disposition des téléphones (clic-droit
   *  « Envoyer vers », glisser sur l'icône, ligne de commande). */
  addLocalFiles: (paths: string[], to?: string) => Promise<number>
  /** Appareils qui peuvent recevoir, pour les menus du système (clic droit). */
  sendTargets: () => { id: string; name: string; computer: boolean; kind: 'phone' | 'tablet' | 'computer' }[]
  /** Enregistre une image copiée sur le PC dans l'historique du presse-papiers
   *  (appelé par l'app de bureau qui lit l'image via Electron). `fp` :
   *  empreinte de la copie, pour ne pas ajouter deux fois la même image. */
  addClipboardImage: (png: Buffer, thumb: string, w: number, h: number, fp?: string) => void
  /** Vérifie une fois le texte du presse-papiers (surveillance pilotée par
   *  l'app de bureau quand manualClipboardPoll est vrai). `true` : nouveau texte. */
  pollClipboard: () => Promise<boolean>
  /** Statistiques et rapports d'erreur (no-op sans opts.telemetry). */
  telemetry: Telemetry
  /** Activité des transferts : événement 'transfer' { active, progress }.
   *  active passe à true dès que des octets passent (dans un sens ou dans
   *  l'autre), à false 30 s après le dernier octet ; progress (0 à 1) est la
   *  progression globale quand elle est connue, sinon null ; running compte
   *  les transferts encore en cours (0 : tout est arrivé). Au plus 2
   *  annonces par seconde, et une au moins toutes les 10 minutes tant que des
   *  octets passent. */
  activity: TransferActivity
  /** L'app de bureau signale un état du système à la page (nouvelle version
   *  sur Mac, démarrage automatique à autoriser) : la page se redessine. */
  setHost: (patch: HostPatch) => void
  /** Allume ou coupe le lancement à l'ouverture de session (menu de l'icône,
   *  écran d'accueil, réglages) : la question est alors considérée comme
   *  répondue. false sans opts.autostart. */
  setAutostart: (on: boolean) => boolean
  /** Flitdrop Pro : plan, limite du jour (plan « off » hors app de bureau). */
  license: License
  close: () => Promise<void>
}

interface PhoneContext {
  dev: Device
  key: Uint8Array
  payload: Record<string, unknown>
}

function rateLimit(max: number, windowMs: number, keyOf?: (req: Request) => string) {
  const hits = new Map<string, { n: number; reset: number }>()
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = keyOf ? keyOf(req) : (req.socket.remoteAddress ?? '?')
    const now = Date.now()
    if (hits.size > 2000) {
      for (const [k, v] of hits) if (v.reset < now) hits.delete(k)
    }
    let h = hits.get(ip)
    if (!h || h.reset < now) {
      h = { n: 0, reset: now + windowMs }
      hits.set(ip, h)
    }
    if (++h.n > max) return res.status(429).json({ code: 'rateLimited' })
    next()
  }
}

// budget des requêtes de transfert d'un appareil appairé, par minute : 500 par
// seconde, au-delà de ce qu'un câble 10 Gbit/s permet entre deux ordinateurs
// (morceaux de 8 Mo), et assez pour 10 000 petites photos par minute.
const TRANSFER_RATE_PER_MIN = 30_000
// chemins (sous /api/phone) comptés dans ce budget. Le statut n'en fait pas
// partie : sans authentification, il reste à la limite stricte par adresse
// (le téléphone ne le demande qu'après une coupure).
const RUNNING_TRANSFER_ROUTE = /^\/transfer\/[^/]+\/(?:chunk\/\d+|finish)$/
const PHONE_TRANSFER_ROUTE = /^\/(?:transfer\/(?:init|[^/]+\/(?:chunk\/\d+|finish))|outbox\/[^/]+\/download)$/

// au-delà, un texte envoyé compte comme un transfert (activité, PC éveillé)
const LARGE_TEXT_BYTES = 64 * 1024

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  if (opts.disableClipboard) process.env.FLITDROP_NO_CLIP = '1'
  const home = flitdropHome(opts.home)
  const cfg = loadConfig(home)
  // port imposé (tests, ligne de commande) : utilisé pour ce lancement
  // seulement, sans toucher au port mémorisé
  const wantedPort = opts.port ?? cfg.port

  // lancement à l'ouverture de session, tel que le système le rapporte
  // (null : inconnu, hors app de bureau). Relu à chaque /state et après un
  // changement ; la statistique du jour lit cette valeur.
  const readAutostart = (): boolean | null => {
    if (!opts.autostart) return null
    try {
      return opts.autostart.get() === true
    } catch {
      return null
    }
  }
  let autostartOn = readAutostart()

  const devices = new DeviceStore(home)
  // codes à 6 chiffres des appairages en attente (fenêtre d'appairage)
  const pairCodes = new PairCodes()
  // hygiène au démarrage : on oublie les appairages inactifs de longue date
  devices.pruneIdle(DEVICE_MAX_IDLE_MS)
  const history = new History(home)
  const outbox = new Outbox(home)
  const hub = new Hub(opts.onEvent)
  const nonces = new NonceCache()
  const activity = new TransferActivity()
  const transfers = new TransferManager(() => cfg, history, hub, activity)
  const clipHistory = new ClipHistory(home)
  let diskFree: number | null = null
  const telemetry = new Telemetry(
    {
      home,
      cfg,
      pairedDevices: () => devices.listPublic().filter((d) => d.status === 'active').length,
      autostart: () => autostartOn,
      plan: () => license.plan(),
      diskFree: () => diskFree,
    },
    opts.telemetry ?? { version: VERSION, channel: 'dev', disabled: true }
  )
  // réglages et état qui changent le contenu des listes du téléphone (nom du
  // PC, historique activé, plan Flitdrop Pro) : voir outboxTag et clipTag
  let settingsGen = 0

  // Adresse ouverte dans le navigateur du système (page d'achat de Flitdrop
  // Pro) : seulement http(s), ou l'adresse fixe du support, jamais
  // interprétée par un shell.
  const openExternal = (url: string): void => {
    if ((!/^https?:\/\/[^\s]+$/i.test(url) && url !== SUPPORT_MAILTO && url !== FEEDBACK_MAILTO) || url.length > 2048) return
    if (opts.openExternal) {
      opts.openExternal(url)
      return
    }
    const child = spawn(systemOpener(), [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  }

  // ---------- Flitdrop Pro ----------
  // Active dans l'app de bureau (opts.license). En développement, une racine
  // des licences imposée l'active aussi. Variables FLITDROP_LICENSE_* : jamais
  // dans l'app empaquetée (elle ne connaît que flitdrop.com, la clé publique
  // de production et les jetons « production »).
  const allowEnv = !opts.license || opts.license.allowEnvOverride === true
  const envOf = (name: string): string => (allowEnv ? (process.env[name] ?? '').trim() : '')
  const httpUrl = (v: string): string | undefined => (/^https?:\/\/[^\s]+$/i.test(v) && v.length <= 512 ? v : undefined)
  // racine (config, claim, renew, restore, page /pro) ; l'ancienne adresse
  // de configuration reste lue (la racine en est déduite)
  const envBase = httpUrl(envOf('FLITDROP_LICENSE_BASE'))
  const envConfigUrl = envBase ? undefined : httpUrl(envOf('FLITDROP_LICENSE_CONFIG_URL'))
  // clé publique du bac à sable : 32 octets en base64, sinon ignorée
  const envKeyRaw = envOf('FLITDROP_LICENSE_PUBLIC_KEY')
  const envKey = /^[A-Za-z0-9+/]{43}=$/.test(envKeyRaw) && Buffer.from(envKeyRaw, 'base64').length === 32 ? envKeyRaw : undefined
  const envTokenEnv = envOf('FLITDROP_LICENSE_ENV')
  const tokenEnv: TokenEnv =
    envTokenEnv === 'sandbox' || envTokenEnv === 'production' ? envTokenEnv : envKey ? 'sandbox' : (opts.license?.tokenEnv ?? 'production')
  const envMark = envOf('FLITDROP_LICENSE_MARK_FILE')
  const systemLocale = opts.license?.systemLocale ?? opts.telemetry?.systemLocale
  const license = new License(
    {
      home,
      cfg,
      track: (event, props) => void telemetry.track(event, props),
      onChange: () => {
        settingsGen++
        hub.broadcast('pro-changed', {})
      },
      lang: () => resolveLang(cfg.lang, langFrom(systemLocale || Intl.DateTimeFormat().resolvedOptions().locale)),
      openUrl: openExternal,
      // achat : la synchro automatique du presse-papiers s'allume, sauf si la
      // personne l'avait coupée elle-même ; le contenu déjà copié ne part pas
      unlocked: (how): void => {
        if (how !== 'purchase' || cfg.clipboardAutoPush || cfg.clipboardAutoPushOffByUser) return
        cfg.clipboardAutoPush = true
        cfg.clipAutoAsked = true
        clip.read().then((t) => (lastClip = t)).catch(() => {})
        saveConfig(home, cfg)
        opts.onSettingsChanged?.()
      },
    },
    {
      active: !!opts.license || !!envBase || !!envConfigUrl,
      baseUrl: envBase ?? (envConfigUrl ? undefined : opts.license?.baseUrl),
      configUrl: envBase ? undefined : (envConfigUrl ?? opts.license?.configUrl),
      fetchImpl: opts.license?.fetchImpl,
      now: opts.license?.now,
      publicKey: envKey ?? opts.license?.publicKey,
      tokenEnv,
      systemLocale,
      machineId: opts.license?.machineId,
      hostFingerprint: opts.license?.hostFingerprint,
      machineRetryMs: opts.license?.machineRetryMs,
      // deuxième emplacement de l'essai : registre (Windows) ou dossier de
      // l'app Electron ; en ligne de commande, un fichier à côté du dossier
      markStore:
        opts.license?.markStore ??
        (envMark ? fileMarkStore(envMark) : opts.license ? defaultMarkStore({ userDataDir: opts.license.userDataDir }) : fileMarkStore(home.replace(/[\\/]+$/, '') + '.t')),
      buildDefault: opts.license?.buildDefault,
      // Microsoft Store : gratuit tant que le serveur ne dit pas storeEnabled
      storeChannel: (): boolean => telemetry.channel() === 'store',
    }
  )
  // historique du presse-papiers vu (PC et téléphones) : en gratuit, les 20
  // derniers textes ; rien n'est effacé pour autant
  // fenêtre du PC : miniatures par adresse ; téléphone : dans la réponse
  const clipThumbUrl = (id: string) => `/api/admin/clipthumb/${id}`
  const clipView = (n = 300, url?: (id: string) => string) => (license.fullFeatures() ? clipHistory.list(n, url) : clipHistory.listTexts(FREE_CLIP_TEXTS))
  const clipVisible = (id: string): boolean => license.fullFeatures() || clipHistory.listTexts(FREE_CLIP_TEXTS).some((e) => e.id === id)
  // photos et vidéos rangées par mois (Pro) : date du fichier sur le
  // téléphone, sinon date d'arrivée
  // Disque externe débranché, dossier effacé : les fichiers arrivent quand même,
  // dans le dossier habituel, et la fenêtre le dit. Le choix de la personne
  // (`lostDir`) revient avec son disque, dès qu'un fichier arrive.
  const ensureFolder = (): void => {
    const keep = (dir: string, lost: string) => {
      cfg.downloadDir = dir
      cfg.lostDir = lost
      try {
        saveConfig(home, cfg)
      } catch {
        // en mémoire pour ce lancement
      }
      hub.broadcast('settings-changed', {})
    }
    const make = (dir: string): boolean => {
      try {
        fs.mkdirSync(dir, { recursive: true })
        return true
      } catch {
        return false
      }
    }
    if (cfg.lostDir && make(cfg.lostDir)) return keep(cfg.lostDir, '')
    if (make(cfg.downloadDir)) return
    const standard = defaultDownloadDir()
    if (cfg.downloadDir !== standard && make(standard)) keep(standard, cfg.downloadDir)
  }
  transfers.beforeBegin = ensureFolder
  transfers.folderFor = (t) =>
    license.monthFolders() && isMedia(t.mime, t.name) ? path.join(cfg.downloadDir, monthFolder(photoDate(t.lastModified, Date.now()))) : cfg.downloadDir

  transfers.deviceKnown = (id) => !!devices.get(id)

  // même règle pour un fichier reçu par le Raccourci iOS (pas de date du
  // téléphone : celle d'arrivée)
  const placeByMonth = <F extends { name: string; path: string; mime?: string }>(f: F): F => {
    if (!license.monthFolders() || !isMedia(f.mime, f.name)) return f
    try {
      const dir = path.join(cfg.downloadDir, monthFolder(Date.now()))
      fs.mkdirSync(dir, { recursive: true })
      const reserved = reserveUniquePath(dir, f.name)
      fs.closeSync(reserved.fd)
      fs.renameSync(f.path, reserved.path)
      return { ...f, path: reserved.path, name: path.basename(reserved.path) }
    } catch {
      return f
    }
  }

  // un transfert téléphone -> PC qui échoue (refus, disque, expiration…) est
  // compté une seule fois, avec son code d'erreur, jamais son nom de fichier.
  transfers.failureHook = (t, status, reason) => telemetry.transferFail('phone_to_pc', kindOf(t.mime), status, reason)
  // textes de la file d'envoi déjà comptés comme reçus par tel téléphone
  const textDelivered = new Set<string>()
  // Transfert réussi, dans un sens ou dans l'autre : statistique, premier
  // transfert (fin du premier envoi guidé) et compteur de la demande de note.
  // La page du PC est prévenue quand l'un des deux change ce qu'elle montre.
  const transferOk = (direction: Direction, kind: Kind, bytes?: number): void => {
    const first = !cfg.firstTransferDone
    telemetry.transferOk(direction, kind, bytes)
    cfg.firstTransferDone = true
    const counted = countTransfer(cfg)
    if (first || counted.changed) {
      try {
        saveConfig(home, cfg)
      } catch {
        // non critique : recompté au prochain transfert
      }
    }
    if (first || counted.due) hub.broadcast('milestone', {})
  }

  // ---------- surveillance du presse-papiers du PC ----------
  // Le seul sens réellement automatisable côté PC : on lit notre propre presse-
  // papiers (aucune restriction OS pour ça). Quand il change : on l'enregistre
  // dans l'historique local (si activé) et on le met à disposition des
  // téléphones (si la synchro est activée). `lastClip` sert d'anti-boucle : le
  // texte reçu d'un téléphone ne doit pas être renvoyé.
  let lastClip = ''
  const sameText = (a: string, b: string): boolean => a === b || a.replace(/\r\n/g, '\n') === b.replace(/\r\n/g, '\n')
  // pour les images : l'app de bureau pousse les images copiées via
  // addClipboardImage. `lastImageHash` évite de ré-enregistrer une image qu'on
  // vient de recopier soi-même depuis l'historique.
  let lastImageHash = ''
  // image posée ici par un autre ordinateur : le système la rend parfois
  // réencodée, elle ne doit pas repartir d'où elle vient
  let remoteImage: { w: number; h: number; until: number } | null = null
  const imageHash = (png: Buffer): string => `${png.length}:${png.length > 64 ? png.subarray(0, 64).toString('hex') : png.toString('hex')}`
  // ---------- destinataires (plusieurs téléphones) ----------
  // gratuit (installation neuve) : un appareil de chaque sorte, les autres en pause
  const pausedIds = (): Set<string> => (license.oneOfEach() ? devices.paused() : new Set())
  const activeDevices = () => {
    const paused = pausedIds()
    return devices.listPublic().filter((d) => d.status === 'active' && !paused.has(d.id))
  }
  // ce que ce téléphone a envoyé lui-même porte son nom dans le presse-papiers ;
  // deux appareils du même nom : on ne peut pas trancher, la page montre tout
  const soleName = (dev: { name: string }): string => (devices.listPublic().filter((d) => d.status === 'active' && d.name === dev.name).length === 1 ? dev.name : '')
  const activePhones = () => activeDevices().filter((d) => !d.computer)
  // Téléphone proposé par défaut pour un envoi du PC : le dernier choisi,
  // sinon le dernier téléphone vu. 'all' seulement si on l'a choisi.
  const defaultSendTo = (): string => {
    const active = activeDevices()
    if (cfg.lastSendTo === 'all') return 'all'
    if (active.some((d) => d.id === cfg.lastSendTo)) return cfg.lastSendTo
    // un ordinateur relié se signale chaque minute : il passerait toujours
    // devant le téléphone, qui reste le choix habituel
    const phones = active.filter((d) => !d.computer)
    const recent = [...(phones.length > 0 ? phones : active)].sort(
      (a, b) => (Date.parse(b.lastSeenAt ?? b.createdAt) || 0) - (Date.parse(a.lastSeenAt ?? a.createdAt) || 0) || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
    )[0]
    return recent?.id ?? 'all'
  }
  // Destinataires d'un envoi du PC. `undefined` : tous, quand un seul
  // téléphone (ou aucun) est appairé, comme avant. `null` : choix invalide
  // (téléphone retiré entre-temps). Un choix explicite devient le défaut.
  const sendTargets = (to: unknown): string[] | undefined | null => {
    const active = activePhones()
    const ids = new Set(active.map((d) => d.id))
    if (to === undefined || to === null || to === '') {
      if (active.length <= 1) return undefined
      to = defaultSendTo()
    } else if (typeof to === 'string') {
      if (to !== 'all' && !ids.has(to)) return null
      if (to !== cfg.lastSendTo) {
        cfg.lastSendTo = to
        try {
          saveConfig(home, cfg)
        } catch {
          // non critique : le choix reste en mémoire pour ce lancement
        }
      }
    }
    if (to === 'all') return active.length <= 1 ? undefined : [...ids]
    if (typeof to === 'string') return active.length <= 1 ? undefined : [to]
    if (!Array.isArray(to) || to.length === 0 || !to.every((x) => typeof x === 'string' && ids.has(x))) return null
    return active.length <= 1 ? undefined : [...new Set(to as string[])]
  }
  // Envoi automatique du presse-papiers : seulement aux téléphones qui le
  // voient. `null` : aucun téléphone autorisé, rien ne part.
  const clipTargets = (): string[] | undefined | null => {
    const active = activePhones()
    // rien que des ordinateurs : ils reçoivent la copie directement
    if (active.length === 0) return devices.computers().length > 0 ? null : undefined
    const allowed = active.filter((d) => d.clipShare).map((d) => d.id)
    if (allowed.length === 0) return null
    return active.length === 1 ? undefined : allowed
  }
  // ---------- ordinateurs reliés (peer.ts) ----------
  const MY_PLATFORM = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'
  const devicesChanged = () => {
    syncDiscovery()
    try {
      opts.onDevicesChanged?.()
    } catch {
      // menus du système non critiques
    }
  }
  const myHosts = () => [...localIPv4s().map((ip) => `${ip}:${actualPort}`), `${os.hostname().split('.')[0]}.local:${actualPort}`].filter(isLanHost)
  const discovery = new Discovery(
    () => ({ name: cfg.deviceName, port: actualPort, instanceId: cfg.instanceId, platform: MY_PLATFORM }),
    () => hub.broadcast('nearby-changed', {})
  )
  const syncDiscovery = () => {
    if (!opts.discovery) return
    if (pairView || devices.computers().length > 0) discovery.start()
    else discovery.stop()
  }
  /** Adresse d'où l'ordinateur vient de parler, avec le port qu'il annonce. */
  const lanFrom = (req: Request, hosts: string[]): string[] => {
    const ip = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const port = hosts[0]?.split(':').pop()
    return port && isLanHost(`${ip}:${port}`) ? [`${ip}:${port}`] : []
  }
  const clientFor = (d: Device): { client: PeerClient; link: PeerLink } => {
    const link: PeerLink = { ...d.link!, hosts: [...d.link!.hosts] }
    // adresses relues à chaque essai : l'autre ordinateur a pu en changer et
    // nous le dire (peerHosts) pendant un envoi
    return { link, client: new PeerClient(link, () => [...(devices.get(d.id)?.link?.hosts ?? []), ...discovery.hostsOf(link.instanceId)]) }
  }
  const online = new Map<string, boolean>()
  const markOnline = (id: string, on: boolean) => {
    if (on) devices.seen(id)
    if (online.get(id) === on) return
    online.set(id, on)
    hub.broadcast('device-online', { id, online: on })
    if (on) pumpPeer(id)
  }
  const greeting = new Set<string>()
  /** Bonjour à un ordinateur relié : en ligne ou non, adresses à jour. */
  /** Ordinateurs reliés qui savent recevoir une image copiée. */
  const takesImages = new Set<string>()
  const greet = async (id: string): Promise<boolean> => {
    const d = devices.get(id)
    if (!d?.link || greeting.has(id)) return online.get(id) === true
    greeting.add(id)
    try {
      const { client, link } = clientFor(d)
      const before = JSON.stringify(link)
      const info = await client.hello({ name: cfg.deviceName, platform: MY_PLATFORM, hosts: myHosts(), instanceId: cfg.instanceId })
      if (info.features.includes('clipimg')) takesImages.add(id)
      else takesImages.delete(id)
      if (JSON.stringify(link) !== before) devices.saveLink(id, link)
      markOnline(id, true)
      return true
    } catch {
      markOnline(id, false)
      return false
    } finally {
      greeting.delete(id)
    }
  }
  const greetAll = () => devices.computers().forEach((d) => void greet(d.id))
  // Un ordinateur est relié : bonjour chaque minute, et tout de suite quand
  // notre adresse change (autre wifi, câble branché), pour qu'il sache où
  // continuer ses envois. Personne de relié : rien à faire, rien ne part.
  let addresses = localIPv4s().join()
  let ticks = 0
  const peerTimer = setInterval(() => {
    if (devices.computers().length === 0) return
    const now = localIPv4s().join()
    const moved = now !== addresses
    addresses = now
    // repart sur les nouvelles cartes si elles ont changé
    if (moved) syncDiscovery()
    if (++ticks % 4 === 0 || moved) greetAll()
  }, 15_000)
  peerTimer.unref?.()

  interface PeerJob {
    file: string
    name: string
    size: number
    historyId: string
    /** copie ou .zip temporaire : effacé une fois parti */
    temp: boolean
    /** dernier signe d'avancement */
    since: number
    busy: boolean
    /** montré « en attente » dans l'historique */
    waiting?: boolean
    memo: SendMemo
  }
  const peerQueues = new Map<string, PeerJob[]>()
  const PEER_WAIT_MS = 24 * 60 * 60 * 1000
  // petits fichiers envoyés en même temps (500 photos n'attendent pas chacune
  // leur tour) ; un gros a le lien pour lui seul
  const PEER_SMALL = CHUNK_SIZE
  const PEER_TOGETHER = 3
  const peerStop = new AbortController()
  // un envoi attend un ordinateur éteint ou en veille : on guette son retour,
  // seulement tant que quelque chose attend
  let waitTimer: ReturnType<typeof setTimeout> | null = null
  const watchReturn = () => {
    if (waitTimer || peerStop.signal.aborted) return
    waitTimer = setTimeout(() => {
      waitTimer = null
      for (const [id, jobs] of peerQueues) {
        if (jobs.length === 0) continue
        if (!jobs.some((j) => j.busy)) void greet(id).then((ok) => (ok ? pumpPeer(id) : undefined))
        watchReturn()
      }
    }, 5_000)
    waitTimer.unref?.()
  }
  const endPeerJob = (jobs: PeerJob[], job: PeerJob) => {
    const i = jobs.indexOf(job)
    if (i >= 0) jobs.splice(i, 1)
    if (job.temp) fs.unlink(job.file, () => {})
  }
  const queueFileTo = (id: string, file: string, name: string, size: number, temp: boolean, folder = false) => {
    const d = devices.get(id)
    if (!d) return
    const entry = history.add({ dir: 'out', kind: 'file', name, size, deviceId: id, deviceName: d.name, status: 'progress', ...(temp ? {} : { path: file }) })
    const jobs = peerQueues.get(id) ?? []
    peerQueues.set(id, jobs)
    jobs.push({ file, name, size, historyId: entry.id, temp, since: Date.now(), busy: false, memo: folder ? { folder } : {} })
    hub.broadcast('history-changed', {})
    pumpPeer(id)
  }
  const pumpPeer = (id: string): void => {
    const jobs = peerQueues.get(id)
    if (!jobs || peerStop.signal.aborted) return
    for (;;) {
      const busy = jobs.filter((j) => j.busy)
      const job = jobs.find((j) => !j.busy)
      if (!job || busy.length >= PEER_TOGETHER) return
      if (busy.length > 0 && (job.size > PEER_SMALL || busy.some((j) => j.size > PEER_SMALL))) return
      job.busy = true
      void sendPeerJob(id, jobs, job)
        .catch(() => false)
        .then((goOn) => {
          job.busy = false
          if (goOn) pumpPeer(id)
          else watchReturn()
        })
    }
  }
  /** Un envoi de la file. Rend false s'il doit attendre (ordinateur éteint). */
  const sendPeerJob = async (id: string, jobs: PeerJob[], job: PeerJob): Promise<boolean> => {
    const d = devices.get(id)
    if (!d?.link || Date.now() - job.since > PEER_WAIT_MS) {
      history.update(job.historyId, { status: 'error', error: d?.link ? 'peerUnreachable' : 'deviceUnknown' })
      endPeerJob(jobs, job)
      return true
    }
    const actKey = `peer:${job.historyId}`
    let lastPush = 0
    try {
      await clientFor(d).client.sendFile(
        job.file,
        job.name,
        (bytes, size) => {
          job.since = Date.now()
          if (job.waiting) {
            job.waiting = false
            history.update(job.historyId, { error: undefined })
            hub.broadcast('history-changed', {})
          }
          activity.update(actKey, bytes, size)
          if (Date.now() - lastPush < 200 && bytes < size) return
          lastPush = Date.now()
          hub.broadcast('peer-progress', { deviceId: id, historyId: job.historyId, name: job.name, bytes, size, deviceName: d.name })
        },
        peerStop.signal,
        job.memo
      )
      history.update(job.historyId, { status: 'ok', error: undefined })
      transferOk('pc_to_phone', kindOf(undefined), job.size)
      endPeerJob(jobs, job)
      online.set(id, true)
      devices.seen(id)
      hub.broadcast('peer-sent', { deviceId: id, historyId: job.historyId, name: job.name, deviceName: d.name })
      return true
    } catch (e) {
      const err = e instanceof PeerError ? e : new PeerError((e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'fileGone' : 'internal')
      if (err.key === 'cancelled') return false
      if (err.key === 'peerUnreachable' || err.key === 'tooManyTransfers') {
        // éteint ou en veille : l'envoi attend son retour
        job.waiting = true
        history.update(job.historyId, { error: 'waiting' })
        if (err.key === 'peerUnreachable') markOnline(id, false)
        return false
      }
      history.update(job.historyId, { status: 'error', error: err.key })
      telemetry.transferFail('pc_to_phone', 'file', err.status, err.key)
      endPeerJob(jobs, job)
      hub.broadcast('peer-failed', { deviceId: id, historyId: job.historyId, name: job.name, deviceName: d.name, code: err.key })
      return true
    } finally {
      activity.end(actKey)
      hub.broadcast('history-changed', {})
    }
  }
  /** Texte vers un ordinateur. `quiet` : copie automatique, aucun message si
   *  l'autre est éteint. Un deuxième essai après un bonjour (adresse changée). */
  const sendTextTo = async (id: string, text: string, mode: 'clip' | 'message', quiet = false): Promise<boolean> => {
    for (let i = 0; i < 2; i++) {
      const d = devices.get(id)
      if (!d?.link) return false
      try {
        await clientFor(d).client.sendText(text, mode)
        transferOk('pc_to_phone', mode === 'clip' ? 'clipboard' : 'text')
        if (!quiet) history.add({ dir: 'out', kind: mode === 'clip' ? 'clip' : 'text', preview: cfg.clipSkipSecrets && secretKind(text) ? '' : text.slice(0, 160), deviceId: id, deviceName: d.name, status: 'ok' })
        hub.broadcast('history-changed', {})
        return true
      } catch {
        if (i === 0 && !(await greet(id))) return false
      }
    }
    return false
  }
  /** Répartit un envoi entre les téléphones (file d'attente, comme toujours)
   *  et les ordinateurs reliés (envoi direct). `null` : destinataire inconnu. */
  const routeTo = (to: unknown): { toPhones: boolean; phones: string[] | undefined; computers: string[] } | null => {
    const all = activeDevices()
    const pcs = new Set(all.filter((d) => d.computer).map((d) => d.id))
    if (pcs.size === 0) {
      const phones = sendTargets(to)
      return phones === null ? null : { toPhones: true, phones, computers: [] }
    }
    const explicit = typeof to === 'string' && to !== ''
    if (to === undefined || to === null || to === '') to = defaultSendTo()
    const want = to === 'all' ? all.map((d) => d.id) : typeof to === 'string' ? [to] : Array.isArray(to) ? [...new Set(to as unknown[])] : []
    const ids = new Set(all.map((d) => d.id))
    if (want.length === 0 || !want.every((x): x is string => typeof x === 'string' && ids.has(x))) return null
    if (explicit && to !== cfg.lastSendTo) {
      cfg.lastSendTo = to as string
      try {
        saveConfig(home, cfg)
      } catch {
        // le choix reste en mémoire pour ce lancement
      }
    }
    const phones = (want as string[]).filter((x) => !pcs.has(x))
    return { toPhones: phones.length > 0, phones: activePhones().length <= 1 ? undefined : phones, computers: (want as string[]).filter((x) => pcs.has(x)) }
  }
  const linkTo = async (host: string, code: string): Promise<Device> => {
    const link = await claimCode(host, code)
    if (link.instanceId === cfg.instanceId) throw new PeerError('peerSelf')
    const mine = devices.create(cfg.instanceId)
    try {
      const client = new PeerClient(link)
      const info = await client.hello({
        name: cfg.deviceName,
        platform: MY_PLATFORM,
        hosts: myHosts(),
        instanceId: cfg.instanceId,
        peer: { id: mine.id, keyB64: mine.keyB64, instanceId: cfg.instanceId, hosts: myHosts() },
      })
      if (!info.features.includes('peer')) throw new PeerError('peerOld')
      for (const id of devices.linkComputer(mine.id, link, { name: info.name, platform: info.platform })) hub.broadcast('device-revoked', { id })
      // confirme la clé de session reçue
      await greet(mine.id)
    } catch (e) {
      if (devices.get(mine.id)?.status !== 'active') devices.revoke(mine.id)
      throw e
    }
    const d = devices.get(mine.id)!
    telemetry.pairingSuccess(d.platform)
    hub.broadcast('device-paired', { id: d.id, name: d.name, platform: d.platform, computer: true })
    devicesChanged()
    return d
  }
  const concealed = (): boolean => {
    try {
      return opts.clipboardConcealed?.() === true
    } catch {
      return false
    }
  }

  /** Ordinateurs reliés où se colle ce qui est copié ici. */
  const clipComputers = (): string[] => (cfg.clipboardAutoPush && license.fullFeatures() ? devices.computers().filter((d) => d.clipShare && !pausedIds().has(d.id)).map((d) => d.id) : [])
  const clip = createClipboardText(opts.clipboardText)
  clip.read().then((t) => (lastClip = t)).catch(() => {})
  // une lecture à la fois : un PowerShell lent (antivirus, disque) ne doit pas
  // empiler les processus d'une vérification à l'autre. clip.read() rend
  // toujours la main (délai max, programme tué) : `polling` ne reste pas coincé.
  let polling = false
  const pollClipboard = async (): Promise<boolean> => {
    if (polling || (!cfg.clipboardAutoPush && !cfg.clipHistoryEnabled)) return false
    polling = true
    let text = ''
    try {
      text = await clip.read().catch(() => '')
    } finally {
      polling = false
    }
    // Windows peut rendre les fins de ligne autrement qu'on les a écrites :
    // même texte, pas une nouvelle copie
    if (!text || sameText(text, lastClip) || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return false
    lastClip = text
    // lien d'appairage ou adresse du Raccourci copiés depuis Flitdrop : ils
    // portent une clé, jamais gardés dans l'historique ni envoyés aux téléphones
    if (looksLikeFlitdropSecret(text)) return false
    // « ne pas garder les mots de passe » : rien n'est noté, rien ne part
    if (cfg.clipSkipSecrets && secretKind(text)) return false
    if (cfg.clipHistoryEnabled && clipHistory.add(text, 'pc', cfg)) {
      hub.broadcast('cliphistory-changed', {})
    }
    // synchro automatique : réservée à Pro quand le mode payant est actif
    const to = cfg.clipboardAutoPush && license.fullFeatures() ? clipTargets() : null
    if (to !== null) {
      outbox.addText(text, 'clipboard', to)
      hub.broadcast('outbox-changed', {})
      hub.broadcast('clip-autopushed', { preview: cfg.clipMaskSecrets && secretKind(text) ? '••••••••' : text.slice(0, 120) })
    }
    const computers = clipComputers()
    for (const id of computers) void sendTextTo(id, text, 'clip', true)
    if (to !== null || computers.length > 0) telemetry.use('clip_synced')
    return true
  }
  const clipTimer = opts.manualClipboardPoll ? undefined : setInterval(() => void pollClipboard(), 1500)
  clipTimer?.unref?.()
  // purge périodique de l'historique (rétention par âge). La même minuterie
  // fait le point quotidien de Flitdrop Pro (configuration une fois par jour,
  // renouvellement, minuit) : aucune minuterie de plus.
  const clipPurgeTimer = setInterval(() => {
    if (clipHistory.size() > 0) clipHistory.purge(cfg)
    sweepDevices()
    license.tick()
  }, 10 * 60 * 1000)
  clipPurgeTimer.unref?.()
  // expire les QR d'appairage non scannés (fenêtre d'exploitation d'une photo
  // du QR minimale, indépendamment des clics sur « Appairer »). Les codes
  // expirés sont gardés en mémoire une heure (identifiant seul, jamais sur le
  // disque) : un téléphone qui en scanne un apprend que le code a expiré.
  const expiredPairings = new Map<string, { ts: number; reported: boolean }>()
  const prunePending = () => {
    const now = Date.now()
    for (const id of devices.prunePending(PENDING_PAIRING_TTL_MS)) expiredPairings.set(id, { ts: now, reported: false })
    for (const [id, v] of expiredPairings) if (now - v.ts > 60 * 60 * 1000 || expiredPairings.size > 200) expiredPairings.delete(id)
  }
  const pendingTimer = setInterval(prunePending, 60 * 1000)
  pendingTimer.unref?.()

  // Fenêtre d'appairage ouverte sur le PC, pour les statistiques du chemin de
  // connexion : les codes montrés depuis son ouverture (renouvelés compris),
  // qr_shown déjà compté ou non, un téléphone l'a-t-il scannée. En mémoire.
  let pairView: { ids: Set<string>; qrSent: boolean; scanned: boolean; openedAt: number; fwAsked: boolean } | null = null
  // une fois par ouverture : au premier renouvellement (renewed vrai), sinon
  // au scan réussi ou à la fermeture (renewed faux)
  const reportQrShown = (renewed: boolean) => {
    if (!pairView || pairView.qrSent) return
    pairView.qrSent = true
    telemetry.track('qr_shown', { renewed })
  }
  const closePairView = () => {
    if (!pairView) return
    reportQrShown(false)
    telemetry.track('pairing_view_closed', { scanned: pairView.scanned })
    pairView = null
  }

  // Pare-feu de Windows (app de bureau sous Windows seulement, voir
  // firewall.ts). Vérifié UNE fois quand le QR est resté visible 45 s sans
  // qu'aucun téléphone ouvre la page, jamais en boucle ; réparé seulement
  // quand la personne clique « Réparer ». En mémoire, jamais sur le disque.
  const fw = {
    status: null as FirewallStatus | null,
    checking: false,
    repairing: false,
    // résultat de la dernière réparation (montré dans la carte)
    repair: null as RepairResult | null,
    // un problème vu a disparu à la vérification suivante
    fixed: false,
    // dernière vérification automatique, et dernier téléphone arrivé
    lastAutoAt: 0,
    reachedAt: 0,
  }
  // au plus une vérification automatique toutes les 10 minutes (la fenêtre
  // d'appairage rouverte plusieurs fois de suite garde le dernier résultat)
  const FIREWALL_AUTO_GAP_MS = 10 * 60 * 1000
  // `kind` : automatique (compté), « Vérifier à nouveau », ou juste après une
  // réparation (seule celle-ci garde le résultat de la réparation affiché)
  const runFirewallCheck = async (kind: 'auto' | 'again' | 'afterRepair'): Promise<void> => {
    if (!opts.firewall) return
    const startedAt = Date.now()
    if (kind !== 'afterRepair') fw.repair = null
    fw.checking = true
    hub.broadcast('host-changed', {})
    let st: FirewallStatus | null = null
    try {
      st = await opts.firewall.check(bestIp())
    } catch {
      st = null
    }
    fw.checking = false
    if (st) {
      if (kind === 'auto') telemetry.track('firewall_check', { network: st.network, blocked: st.blocked, allowed: st.allowed })
      // un téléphone est arrivé pendant la vérification : rien à montrer
      const reached = fw.reachedAt >= startedAt
      const had = !!fw.status?.problem
      fw.status = reached ? null : st
      fw.fixed = had && !fw.status?.problem
    }
    hub.broadcast('host-changed', {})
  }
  const runFirewallRepair = async (status: FirewallStatus): Promise<void> => {
    if (!opts.firewall) return
    fw.repairing = true
    fw.repair = null
    fw.fixed = false
    hub.broadcast('host-changed', {})
    let result: RepairResult = 'failed'
    try {
      result = await opts.firewall.repair(status)
    } catch {
      result = 'failed'
    }
    if (result !== 'ok' && result !== 'cancelled') result = 'failed'
    fw.repairing = false
    fw.repair = result
    telemetry.track('firewall_repair', { result })
    // règle posée : on revérifie tout de suite ; refus ou échec : la carte
    // reste, avec les étapes à faire soi-même
    if (result === 'ok') await runFirewallCheck('afterRepair')
    else hub.broadcast('host-changed', {})
  }
  const firewallReached = () => {
    fw.reachedAt = Date.now()
    if (fw.status || fw.fixed || fw.repair) {
      fw.status = null
      fw.fixed = false
      fw.repair = null
      hub.broadcast('host-changed', {})
    }
  }

  const pendingApprovals = new Map<string, (ok: boolean) => void>()
  transfers.approvalHook = (info) =>
    new Promise<boolean>((resolve) => {
      const id = randomToken(6)
      pendingApprovals.set(id, (ok) => {
        pendingApprovals.delete(id)
        resolve(ok)
      })
      hub.broadcast('approval-request', { id, ...info })
      setTimeout(() => {
        const cb = pendingApprovals.get(id)
        if (cb) {
          pendingApprovals.delete(id)
          hub.broadcast('approval-expired', { id })
          resolve(false)
        }
      }, 60_000).unref?.()
    })

  const aad = (deviceId: string, purpose: string, extra = '') =>
    `${PROTOCOL_TAG}|${deviceId}|${purpose}${extra ? '|' + extra : ''}`

  // Langue des réponses en clair (Raccourci iOS, garde admin) : le réglage du PC,
  // sinon la langue de l'appareil/navigateur qui appelle. Les erreurs de l'API
  // JSON, elles, sont renvoyées en CODES et traduites côté client.
  const reqLang = (req: Request) => resolveLang(cfg.lang, acceptLang(req.headers['accept-language']))
  const st = (req: Request, key: string, params?: Record<string, string | number>) => tr(reqLang(req), key, params)

  const app = express()
  app.disable('x-powered-by')
  // chaîne de requête lue à plat (querystring de Node) : seuls des paramètres
  // simples servent ici, et le module qs d'Express a des failles de déni de service
  app.set('query parser', 'simple')

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    // La page du PC (loopback + jeton) affiche des miniatures d'aperçu de liens
    // (YouTube, images) dans l'historique du presse-papiers : on autorise donc
    // les images https, mais seulement là. La page téléphone reste stricte.
    res.setHeader(
      'Content-Security-Policy',
      req.path === '/app/viewer.html' ? CSP_VIEWER : req.path.startsWith('/app') ? CSP_ADMIN : req.path === PHONE_CRYPTO_WORKER ? CSP_WORKER : CSP
    )
    next()
  })

  // ---------- authentification ----------

  const adminOk = (req: Request): boolean => {
    const cookie = parseCookies(req.headers.cookie)[ADMIN_COOKIE]
    const q = typeof req.query.k === 'string' ? req.query.k : ''
    const h = typeof req.headers['x-admin-token'] === 'string' ? (req.headers['x-admin-token'] as string) : ''
    const tok = q || h || cookie || ''
    return tok.length > 0 && timingSafeEqualStr(tok, cfg.adminToken)
  }

  const phoneAuth = (purpose: string) => (req: Request, res: Response, next: NextFunction) => {
    const id = String(req.headers['x-wd-device'] ?? '')
    const dev = id ? devices.get(id) : undefined
    if (!dev) return res.status(403).json({ code: 'deviceUnknown' })
    const envelope = (req.body as { p?: unknown })?.p
    if (typeof envelope !== 'string') return res.status(403).json({ code: 'authRefused' })
    // essaie la clé courante puis la clé de session en attente (fenêtre de
    // rotation) ; si c'est celle en attente qui ouvre, on la promeut (preuve
    // que le téléphone l'a bien adoptée) et on abandonne l'ancienne.
    for (const cand of devices.candidateKeys(dev.id)) {
      try {
        const payload = openFreshJSON<Record<string, unknown>>(cand.key, envelope, aad(dev.id, purpose), nonces)
        if (cand.pending) devices.promoteKey(dev.id)
        ;(req as Request & { wd: PhoneContext }).wd = { dev, key: cand.key, payload }
        return next()
      } catch {
        // clé suivante
      }
    }
    res.status(403).json({ code: 'authRefused' })
  }

  const wd = (req: Request): PhoneContext => (req as Request & { wd: PhoneContext }).wd

  // ---------- activité des transferts ----------

  // Compte les octets d'un corps de requête au fil de l'eau. L'écouteur ne se
  // branche qu'au moment où le vrai lecteur (analyseur, busboy) se branche :
  // brancher « data » plus tôt ferait couler le flux dans le vide.
  const watchBody = (req: Request, onBytes: (n: number) => void) => {
    const onNew = (ev: string | symbol) => {
      if (ev !== 'data') return
      req.off('newListener', onNew)
      req.on('data', (c: Buffer) => onBytes(c.length))
    }
    req.on('newListener', onNew)
  }
  /** Corps d'un morceau, dans un ArrayBuffer à lui seul. null : connexion
   *  coupée avant la fin. */
  const readChunkBody = (req: Request, max: number): Promise<Uint8Array | 'tooBig' | null> =>
    new Promise((resolve) => {
      const announced = Number(req.headers['content-length'])
      if (announced > max) return resolve('tooBig')
      let buf = new Uint8Array(Number.isInteger(announced) ? announced : 0)
      let got = 0
      req.on('data', (c: Buffer) => {
        if (got + c.length > max) {
          req.pause()
          return resolve('tooBig')
        }
        if (got + c.length > buf.length) {
          // longueur non annoncée : le tampon grandit au fur et à mesure
          const bigger = new Uint8Array(Math.min(max, Math.max(got + c.length, buf.length * 2)))
          bigger.set(buf.subarray(0, got))
          buf = bigger
        }
        buf.set(c, got)
        got += c.length
      })
      req.once('end', () => resolve(got === buf.length ? buf : buf.slice(0, got)))
      req.once('close', () => resolve(null))
      req.once('error', () => resolve(null))
    })
  // Corps d'au moins `minBytes` (envoi par Raccourci) : compté comme un
  // transfert, avec sa progression quand la taille est annoncée. `allow` :
  // seulement pour un expéditeur reconnu, sinon n'importe qui sur le wifi
  // garderait le PC éveillé avec de faux envois.
  const trackBody = (prefix: string, minBytes: number, allow: (req: Request) => boolean) => (req: Request, _res: Response, next: NextFunction) => {
    const total = Number(req.headers['content-length']) || 0
    if (total < minBytes || !allow(req)) return next()
    const key = `${prefix}:${randomToken(6)}`
    let got = 0
    watchBody(req, (n) => {
      got += n
      activity.update(key, got, total)
    })
    const done = () => activity.end(key)
    req.once('end', done)
    req.once('close', done)
    next()
  }

  // ---------- pages ----------

  app.get('/', (_req, res) => res.redirect('/s/'))

  // Chemin de connexion : un téléphone a ouvert la page (QR scanné). Compté
  // ici, par le PC, jamais par le téléphone ; la page elle-même, pas ses
  // fichiers. Une page ouverte sur le PC lui-même n'est pas un téléphone.
  // Seulement quand un QR attend d'être scanné : un téléphone déjà appairé qui
  // rouvre son icône ou recharge la page n'est pas compté.
  const pairingShown = () => {
    const now = Date.now()
    return devices.listPublic().some((d) => d.status === 'pending' && now - Date.parse(d.createdAt) <= PENDING_PAIRING_TTL_MS)
  }
  app.use('/s', (req, _res, next) => {
    if (req.method === 'GET' && (req.path === '/' || req.path === '/index.html') && !isLoopback(req.socket.remoteAddress)) {
      // un téléphone joint le PC : le pare-feu ne le bloque pas sur ce réseau
      firewallReached()
      if (pairingShown()) {
        const ua = req.headers['user-agent']
        telemetry.phonePageOpened(req.socket.remoteAddress ?? '?', typeof ua === 'string' ? ua : undefined)
        if (pairView) pairView.scanned = true
      }
    }
    next()
  })

  // Page et manifeste du téléphone portent le nom du PC : « Flitdrop · TOUR ».
  // Deux PC donnent deux icônes distinctes sur l'écran d'accueil (le nom est
  // lu au moment où on ajoute l'icône). Fichiers lus une fois, nom inséré à
  // chaque demande (il peut changer dans les réglages).
  const phoneFiles = new Map<string, string>()
  const phoneFile = (name: string): string | undefined => {
    let v = phoneFiles.get(name)
    if (v === undefined) {
      try {
        v = fs.readFileSync(path.join(PUBLIC_DIR, 'phone', name), 'utf8')
      } catch {
        return undefined
      }
      phoneFiles.set(name, v)
    }
    return v
  }
  app.get(['/s/', '/s/index.html'], (req, res, next) => {
    // « /s » sans barre finale : laissé au serveur de fichiers, qui redirige
    // vers « /s/ » (sinon les adresses relatives de la page seraient fausses)
    if (!req.path.endsWith('/') && !req.path.endsWith('/index.html')) return next()
    const html = phoneFile('index.html')
    if (!html) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.type('html').send(phonePageHtml(html, cfg.deviceName))
  })
  app.get('/s/manifest.webmanifest', (_req, res, next) => {
    const raw = phoneFile('manifest.webmanifest')
    if (!raw) return next()
    let body: string
    try {
      body = phoneManifest(raw, cfg.deviceName)
    } catch {
      return next()
    }
    res.setHeader('Cache-Control', 'no-store')
    res.type('application/manifest+json').send(body)
  })

  app.use(
    '/s',
    express.static(path.join(PUBLIC_DIR, 'phone'), {
      index: 'index.html',
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
    })
  )

  // gardés en cache mais revérifiés (304) : une mise à jour montre tout de suite
  // les nouvelles images au lieu des anciennes pendant 7 jours
  app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }))

  const desktopGuard = (req: Request, res: Response, next: NextFunction) => {
    if (!isLoopback(req.socket.remoteAddress)) return res.status(403).send(st(req, 'srv.loopbackOnly'))
    if (!adminOk(req)) return res.status(401).send(st(req, 'srv.adminBadLink'))
    if (typeof req.query.k === 'string' && req.query.k.length > 0) {
      res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${encodeURIComponent(cfg.adminToken)}; HttpOnly; SameSite=Strict; Path=/`)
    }
    next()
  }
  app.use(
    '/app',
    desktopGuard,
    express.static(path.join(PUBLIC_DIR, 'desktop'), {
      index: 'index.html',
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
    })
  )

  // ---------- API téléphone (enveloppes chiffrées) ----------

  const jsonSmall = express.json({ limit: '256kb' })
  // texte en clair borné à MAX_TEXT_BYTES (1 Mo) ; +chiffrement +base64 +JSON => ~2 Mo
  const jsonText = express.json({ limit: '2mb' })
  // image copiée sur un autre ordinateur (chiffrée et en base64)
  const jsonImage = express.json({ limit: Math.ceil(MAX_CLIP_IMAGE * 1.9) + 1_000_000 })

  // Garde montée AVANT tout body-parser : on refuse un appareil inconnu et on
  // limite le débit sans jamais bufferiser le corps d'un attaquant non appairé.
  const phoneRate = rateLimit(240, 60_000)
  // Les requêtes de transfert d'un téléphone appairé (début, morceaux, statut,
  // fin, téléchargement) ont leur propre budget, par appareil et bien plus
  // large : une vidéo à pleine vitesse du wifi ou un lot de 100 photos en font
  // des centaines par minute. Chaque morceau est de toute façon authentifié
  // (déchiffrement refusé s'il est forgé). Tout le reste, et surtout les
  // appareils inconnus, garde la limite stricte par adresse.
  // Clé = appareil ET adresse : l'identifiant circule en clair sur le wifi,
  // quelqu'un qui l'a vu passer ne remplit que son propre compteur, jamais
  // celui du vrai téléphone.
  const transferRate = rateLimit(
    TRANSFER_RATE_PER_MIN,
    60_000,
    (req) => `dev:${String(req.headers['x-wd-device'] ?? '')}|${req.socket.remoteAddress ?? '?'}`
  )
  // Appairage par code à 6 chiffres (voir codepair.ts) : le téléphone est
  // déjà sur la page de ce PC (icône de l'écran d'accueil, adresse tapée) et
  // tape le code affiché à côté du QR code. Réponse chiffrée par l'échange
  // X25519 : la clé d'appairage ne passe jamais en clair sur le wifi.
  app.post('/api/pair/code', rateLimit(10, 60_000), jsonSmall, (req, res) => {
    const body = (req.body ?? {}) as { code?: unknown; pub?: unknown }
    const code = normalizeCode(body.code)
    if (typeof body.pub !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.pub)) return res.status(400).json({ code: 'badRequest' })
    const id = pairCodes.claim(code)
    const dev = id ? devices.get(id) : undefined
    if (!dev || dev.status !== 'pending') return res.status(404).json({ code: 'pairCodeWrong' })
    const hs = pcHandshake(body.pub, code)
    if (!hs) return res.status(400).json({ code: 'badRequest' })
    telemetry.track('pair_code_used')
    res.json({ pub: hs.pcPub, p: sealJSON(hs.key, { id: dev.id, keyB64: dev.keyB64, instanceId: cfg.instanceId }, CODEPAIR_AAD) })
  })

  app.use('/api/phone', (req, res, next) => {
    const id = String(req.headers['x-wd-device'] ?? '')
    const dev = id ? devices.get(id) : undefined
    if (dev && dev.status === 'active' && PHONE_TRANSFER_ROUTE.test(req.path)) return transferRate(req, res, next)
    return phoneRate(req, res, next)
  })
  app.use('/api/phone', (req, res, next) => {
    const id = String(req.headers['x-wd-device'] ?? '')
    const dev = id ? devices.get(id) : undefined
    if (!dev) {
      // QR scanné après son expiration : le téléphone dit « code expiré,
      // rescanne le nouveau code » au lieu de « téléphone retiré »
      const gone = id ? expiredPairings.get(id) : undefined
      if (gone) {
        if (!gone.reported) {
          gone.reported = true
          telemetry.track('qr_expired_scan')
        }
        return res.status(403).json({ code: 'pairingExpired' })
      }
      return res.status(403).json({ code: 'deviceUnknown' })
    }
    // liaison au PC : un appairage créé sur une autre machine (instanceId
    // différent) est refusé, même s'il se présente sur le même wifi.
    if (dev.instanceId && dev.instanceId !== cfg.instanceId)
      return res.status(409).json({ code: 'wrongPc' })
    // QR scanné mais pas encore de hello : rien d'autre que le hello. Sans
    // cela, une photo du QR (ou une page modifiée qui saute le hello) lirait
    // ce qui attend le premier téléphone. La page du téléphone, anciennes
    // versions comprises, commence toujours par le hello.
    if (dev.status !== 'active' && req.path !== '/hello') return res.status(403).json({ code: 'authRefused' })
    // en pause (gratuit : un appareil de chaque sorte) ; un envoi déjà
    // commencé finit toujours
    // l'achat de Pro passe toujours : c'est lui qui réveille l'appareil
    if (dev.status === 'active' && req.path !== '/pro' && !RUNNING_TRANSFER_ROUTE.test(req.path) && pausedIds().has(dev.id)) return res.status(402).json({ code: 'deviceLimit', error: 'device_limit' })
    next()
  })

  // Le même téléphone ne s'affiche qu'une fois : ses anciens appairages
  // (rescanné, icône de l'écran d'accueil, adresse du PC changée) laissent la
  // place au nouveau, qui reprend leur nom, le presse-papiers, ce qui les
  // attendait et l'adresse du Raccourci iPhone.
  const sameDeviceReplaced = (oldIds: string[], newId: string) => {
    if (oldIds.length === 0) return
    outbox.shareTargets(oldIds, newId)
    transfers.adopt(oldIds, newId)
    if (oldIds.includes(cfg.lastSendTo)) {
      cfg.lastSendTo = newId
      saveConfig(home, cfg)
    }
    for (const id of oldIds) hub.broadcast('device-revoked', { id })
  }
  /** Le même appareil relié plusieurs fois ne reste affiché qu'une fois. */
  const sweepDevices = () => {
    const done = devices.sweepTwins()
    for (const { kept, gone } of done) sameDeviceReplaced(gone, kept)
    if (done.length > 0) devicesChanged()
  }
  /** Preuve donnée par la page : son appairage d'avant (`prev.id`) a chiffré
   *  l'identifiant du nouveau avec sa clé. Rend l'ancien identifiant, ou ''. */
  const provenPrevious = (prev: unknown, newId: string): string => {
    const p = prev as { id?: unknown; proof?: unknown } | null
    if (!p || typeof p.id !== 'string' || typeof p.proof !== 'string' || p.id === newId) return ''
    const old = devices.get(p.id)
    if (!old || old.status === 'pending' || (old.instanceId && old.instanceId !== cfg.instanceId)) return ''
    for (const cand of devices.candidateKeys(old.id)) {
      try {
        const body = openFreshJSON<{ id?: unknown }>(cand.key, p.proof, aad(old.id, 'replace'), nonces)
        if (body.id === newId) return old.id
      } catch {
        // clé suivante
      }
    }
    return ''
  }

  // Dernière adresse de chaque téléphone sur le wifi (en mémoire seulement), et
  // fiches proposées à une icône reliée à part (icône -> fiche du téléphone)
  const phoneIps = new Map<string, { ip: string; at: number }>()
  const iconOffers = new Map<string, { to: string; icon: boolean }>()

  app.post('/api/phone/hello', jsonSmall, phoneAuth('hello'), (req, res) => {
    const { dev, key, payload } = wd(req)
    // appairage mis de côté qui revient : c'était un autre téléphone
    if (dev.status === 'retired') devices.unretire(dev.id)
    // un autre ordinateur (peer.ts) : il remet de quoi lui envoyer en retour
    const given = dev.status === 'pending' ? cleanPeerLink(payload.peer) : null
    const isComputer = !!given && given.instanceId !== cfg.instanceId
    const wasPending = devices.activate(dev.id, {
      name: typeof payload.deviceLabel === 'string' ? payload.deviceLabel : undefined,
      platform: typeof payload.platform === 'string' ? payload.platform : undefined,
      hw: payload.hw,
    })
    if (isComputer && given) {
      const from = lanFrom(req, given.hosts)
      const gone = devices.linkComputer(dev.id, { ...given, hosts: cleanHosts([...from, ...given.hosts]) }, {
        name: typeof payload.deviceLabel === 'string' ? payload.deviceLabel : undefined,
        platform: typeof payload.platform === 'string' ? payload.platform : undefined,
      })
      for (const id of gone) hub.broadcast('device-revoked', { id })
      // l'autre sens, vérifié tout de suite
      setTimeout(() => void greet(dev.id), 300).unref?.()
    } else if (dev.link && Array.isArray(payload.peerHosts)) {
      const hosts = cleanHosts(payload.peerHosts)
      const next = cleanHosts([...lanFrom(req, hosts), ...hosts])
      if (next.length > 0 && next.join() !== dev.link.hosts.join()) devices.saveLink(dev.id, { ...dev.link, hosts: next })
      markOnline(dev.id, true)
    }
    // code « Ouvrir sur iPhone » : la page reprend la fiche de ce téléphone
    // (son icône, s'il en a une, continue donc de marcher aussi)
    const back = !isComputer && typeof payload.icon === 'boolean' ? devices.reopened(dev.id) : undefined
    if (wasPending && !isComputer && !back) {
      const prevId = provenPrevious(payload.prev, dev.id)
      if (prevId && devices.replace(prevId, dev.id)) sameDeviceReplaced([prevId], dev.id)
    }
    if (!back) sameDeviceReplaced(devices.retireTwins(dev.id), dev.id)
    // L'icône de l'écran d'accueil d'un iPhone ne voit pas ce que Safari a
    // gardé. Reliée à part, elle reprend la fiche que ce téléphone a déjà ;
    // l'ancienne fiche ne part qu'une fois l'échange confirmé par l'icône.
    const ip = String(req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    let sameAs: { id: string; key: string } | undefined
    if (!isComputer && !dev.link && typeof payload.icon !== 'boolean') devices.noteFrom(dev.id)
    if (!isComputer && !dev.link && typeof payload.icon === 'boolean') {
      devices.noteFrom(dev.id, payload.icon)
      phoneIps.set(dev.id, { ip, at: Date.now() })
      const gone = [...iconOffers].filter(([, o]) => o.to === dev.id && o.icon === payload.icon).map(([from]) => from)
      for (const from of gone) {
        iconOffers.delete(from)
        if (devices.absorb(from, dev.id)) sameDeviceReplaced([from], dev.id)
      }
      if (gone.length > 0) devicesChanged()
      if (back) {
        if (back.status === 'retired') devices.unretire(back.id)
        iconOffers.set(dev.id, { to: back.id, icon: payload.icon })
        sameAs = { id: back.id, key: back.keyB64 }
      } else if (payload.icon) {
        const twin = devices.iconTwin(dev.id, (id) => {
          const seen = phoneIps.get(id)
          return !!seen && seen.ip === ip && Date.now() - seen.at < 24 * 60 * 60 * 1000
        })
        if (twin) {
          iconOffers.set(dev.id, { to: twin.id, icon: true })
          sameAs = { id: twin.id, key: twin.keyB64 }
        }
      }
    }
    // Au TOUT PREMIER hello on démarre une rotation « make-before-break » : une
    // clé de session est générée EN ATTENTE (l'ancienne reste valide) et renvoyée
    // chiffrée sous l'ancienne (`key`, que le téléphone possède). On la re-renvoie
    // à chaque hello tant qu'elle n'est pas confirmée : ainsi une réponse perdue
    // ne bloque jamais le téléphone, et une photo du QR cesse de valoir dès que le
    // vrai téléphone confirme (1re requête sous la nouvelle clé -> promotion).
    if (wasPending) devices.beginRotation(dev.id)
    // appairé (QR code ou code) : son code à 6 chiffres ne sert plus
    if (wasPending) pairCodes.forget(dev.id)
    // un téléphone de plus : ce qui attendait « tous » reste aux téléphones
    // déjà appairés, le nouveau ne voit pas ce qui a été envoyé avant lui.
    // Le même téléphone rescanné, lui, retrouve ce qui attendait son ancien
    // appairage (même système, même nom).
    if (wasPending && !isComputer) {
      const twins = devices.twinIds(dev.id)
      if (twins.length > 0) outbox.shareTargets(twins, dev.id)
      else {
        const others = activePhones().filter((d) => d.id !== dev.id).map((d) => d.id)
        if (others.length > 0) outbox.restrictUntargeted(others)
      }
    }
    const rotatedKey = devices.pendingKey(dev.id)
    const fresh = devices.get(dev.id)
    if (wasPending) hub.broadcast('device-paired', { id: dev.id, name: fresh?.name, platform: fresh?.platform, computer: isComputer })
    if (wasPending) devicesChanged()
    else hub.broadcast('device-online', { id: dev.id, name: fresh?.name })
    // compté côté serveur : une seule fois par appairage, même avec plusieurs onglets
    if (wasPending && !back) telemetry.pairingSuccess(fresh?.platform)
    else telemetry.phoneConnect(dev.id, fresh?.platform)
    // scanné depuis la fenêtre d'appairage ouverte (premier code ou renouvelé)
    if (wasPending && pairView?.ids.has(dev.id)) {
      pairView.scanned = true
      reportQrShown(false)
    }
    res.json({
      p: sealJSON(
        key,
        {
          desktopName: cfg.deviceName,
          platform: MY_PLATFORM,
          maxFileMB: cfg.maxFileMB,
          chunkSize: CHUNK_SIZE,
          requireApproval: cfg.requireApproval,
          product: PRODUCT_NAME,
          version: VERSION,
          // identité de CE PC : le téléphone l'épingle et refuse de dialoguer
          // avec un autre PC qui répondrait à la même adresse (wifi partagé).
          instanceId: cfg.instanceId,
          // clé de session (présente seulement au 1er hello) : le téléphone
          // remplace la clé du QR par celle-ci pour la suite.
          newKey: rotatedKey,
          // icône reliée à part : la fiche que ce téléphone a déjà ici
          sameAs,
          // adresses de secours : si l'IP du PC change, la page sait où le
          // retrouver sans re-scanner le QR code.
          hosts: [
            ...localIPv4s().map((ip) => `${ip}:${actualPort}`),
            `${os.hostname().split('.')[0]}.local:${actualPort}`,
          ],
          features: PHONE_FEATURES,
          // l'app de ce téléphone, si elle est en vente
          apps: license.phoneApps(),
        },
        aad(dev.id, 'hello:res')
      ),
    })
  })

  // Flitdrop Pro dans l'app Android : où en est cet ordinateur, et l'achat
  // Google que le téléphone lui confie (`purchase`, vérifié par flitdrop.com)
  app.post('/api/phone/pro', jsonSmall, phoneAuth('pro'), async (req, res) => {
    const { dev, key, payload } = wd(req)
    devices.touch(dev.id)
    const result = payload.purchase === undefined ? undefined : await license.redeemPlay(payload.purchase).catch(() => 'busy' as const)
    res.json({ p: sealJSON(key, { plan: license.plan(), sale: license.playSale(), result }, aad(dev.id, 'pro:res')) })
  })

  // l'autre ordinateur retire la liaison : elle part des deux côtés
  app.post('/api/phone/bye', jsonSmall, phoneAuth('bye'), (req, res) => {
    const { dev, key } = wd(req)
    res.json({ p: sealJSON(key, { ok: true }, aad(dev.id, 'bye:res')) })
    if (!dev.link) return
    devices.revoke(dev.id)
    void transfers.dropDevice(dev.id)
    hub.broadcast('device-revoked', { id: dev.id })
    devicesChanged()
  })

  app.post('/api/phone/transfer/init', jsonSmall, phoneAuth('init'), async (req, res) => {
    const { dev, key, payload } = wd(req)
    // Flitdrop Pro, version gratuite : 30 fichiers par jour (10 si installé depuis la 0.7.2), refusés ici, au
    // début du transfert (jamais en route : un transfert commencé finit). Le
    // téléphone garde le reste en attente. Pas de `code` : une page plus
    // ancienne montre « Erreur 402 » plutôt qu'un texte faux.
    // Un transfert repris a déjà été compté.
    if (!transfers.resumes(dev.id, payload.meta) && !license.canStartFile(transfers.activeCount())) {
      license.noteRefused()
      return res.status(402).json(license.limitBody())
    }
    try {
      const t = await transfers.init(dev, payload.meta as never)
      // `have` : morceaux déjà écrits ici, à ne pas renvoyer
      res.json({ p: sealJSON(key, { transferId: t.id, have: t.have, ...(t.resumed ? { resumed: true } : {}) }, aad(dev.id, 'init:res')) })
    } catch (e) {
      const err = e as ApiError
      const meta = payload.meta as { mime?: unknown } | undefined
      telemetry.transferFail('phone_to_pc', kindOf(typeof meta?.mime === 'string' ? meta.mime : undefined), httpStatus(err.code), err.key ?? 'internal')
      res.status(httpStatus(err.code)).json({ code: err.key ?? 'internal' })
    }
  })

  app.post(
    '/api/phone/transfer/:tid/chunk/:n',
    // l'appareil est déjà vérifié par la garde montée sur /api/phone (avant tout
    // buffering) : on ne lit pas 8 Mo pour un inconnu. On vérifie aussi le
    // transfert et l'indice AVANT de lire le corps : un morceau pour un
    // transfert qui n'existe pas ne coûte rien.
    (req, res, next) => {
      const dev = devices.get(String(req.headers['x-wd-device'] ?? ''))
      const t = transfers.get(String(req.params.tid))
      if (!dev || !t || t.deviceId !== dev.id) return res.status(404).json({ code: 'transferNotFound' })
      const n = Number(req.params.n)
      if (!Number.isInteger(n) || n < 0 || n >= t.chunks) return res.status(400).json({ code: 'badIndex' })
      // un morceau de 8 Mo peut mettre longtemps sur un wifi lent : chaque
      // paquet reçu prolonge l'activité, pas seulement le morceau complet.
      // Seulement une fois un premier morceau accepté (déchiffré) : un corps
      // forgé avec l'identifiant vu passer en clair ne réveille pas le PC.
      // Les octets en route font aussi avancer la barre et la vitesse du PC
      // (sinon elles ne bougeaient qu'à chaque morceau de 8 Mo complet), avec
      // la même règle : seulement depuis une adresse dont un morceau de ce
      // transfert a déjà été déchiffré, et jamais pour un morceau déjà reçu.
      // Un corps forgé par un autre appareil du wifi ne fait rien bouger.
      const from = req.socket.remoteAddress ?? ''
      const counts = !t.have.has(n) && !!t.trustedFrom?.has(from)
      let inflight = 0
      watchBody(req, (bytes) => {
        activity.keep(`up:${t.id}`)
        if (counts) inflight += transfers.noteInflight(t, bytes)
      })
      const release = () => {
        if (inflight > 0) transfers.noteInflight(t, -inflight)
        inflight = 0
      }
      ;(req as Request & { wdRelease?: () => void }).wdRelease = release
      res.once('close', release)
      next()
    },
    async (req, res) => {
      const release = (req as Request & { wdRelease?: () => void }).wdRelease ?? (() => {})
      // corps rassemblé dans un tampon à lui seul : il est ensuite donné tel
      // quel au fil qui le déchiffre et l'écrit, sans autre copie
      const body = await readChunkBody(req, MAX_CHUNK_BODY)
      if (body === null) return // connexion coupée en route
      if (body === 'tooBig') return res.status(413).json({ code: 'internal' })
      // l'appareil ou le transfert a pu partir pendant la réception
      const dev = devices.get(String(req.headers['x-wd-device'] ?? ''))
      if (!dev) return res.status(403).json({ code: 'deviceUnknown' })
      const t = transfers.get(String(req.params.tid))
      if (!t || t.deviceId !== dev.id) return res.status(404).json({ code: 'transferNotFound' })
      const n = Number(req.params.n)
      if (body.length === 0 && !t.have.has(n)) return res.status(400).json({ code: 'missingBody' })
      // même essai double-clé que phoneAuth (fenêtre de rotation)
      const keys = devices.candidateKeys(dev.id)
      const from = req.socket.remoteAddress ?? ''
      try {
        // octets en route retirés au moment même où le morceau compte dans
        // t.bytes : la barre du PC ne recule pas entre les deux
        const used = await transfers.receive(t, n, body, keys.map((k) => k.key), aad(dev.id, 'chunk', `${t.id}|${n}`), release)
        if (used >= 0) {
          if (keys[used]?.pending) devices.promoteKey(dev.id)
          // morceau authentique : les octets en route depuis cette adresse
          // comptent désormais dans la progression du PC
          ;(t.trustedFrom ??= new Set()).add(from)
        }
        res.json({ received: t.received })
      } catch (e) {
        const err = e as ApiError
        // si le transfert expire ensuite, c'est la raison
        t.lastErrorKey = err.key ?? 'internal'
        t.lastErrorStatus = httpStatus(err.code)
        res.status(httpStatus(err.code)).json({ code: err.key ?? 'internal', error: err.message })
      } finally {
        release()
      }
    }
  )

  // Statut d'un transfert : le téléphone interroge « combien de morceaux
  // as-tu reçus ? » pour reprendre exactement là où la coupure a eu lieu,
  // au lieu de renvoyer tout le fichier.
  app.get('/api/phone/transfer/:tid/status', (req, res) => {
    const id = String(req.headers['x-wd-device'] ?? '')
    const dev = id ? devices.get(id) : undefined
    if (!dev) return res.status(403).json({ code: 'deviceUnknown' })
    const t = transfers.get(String(req.params.tid))
    if (!t || t.deviceId !== dev.id) {
      // déjà rangé, mais la réponse s'est perdue : tout est là, il ne reste
      // qu'à redemander « fini »
      const d = transfers.finished(String(req.params.tid), dev.id)
      if (d) return res.json({ received: d.chunks, chunks: d.chunks, bytes: d.size, size: d.size, have: Array.from({ length: d.chunks }, (_, i) => i) })
      return res.status(404).json({ code: 'transferNotFound' })
    }
    // `have` = indices déjà reçus : le téléphone reprend en ne renvoyant QUE ce
    // qui manque (envoi parallèle, reprise après coupure), à l'octet près.
    res.json({ received: t.received, chunks: t.chunks, bytes: t.bytes, size: t.size, have: [...t.have].sort((a, b) => a - b) })
  })

  app.post('/api/phone/transfer/:tid/finish', jsonSmall, phoneAuth('finish'), async (req, res) => {
    const { dev, key, payload } = wd(req)
    const tid = String(req.params.tid)
    const t = transfers.get(tid)
    const before = payload.transferId === tid ? transfers.finished(tid, dev.id) : undefined
    if (before) return res.json({ p: sealJSON(key, { ok: true, name: before.name }, aad(dev.id, 'finish:res')) })
    if (!t || t.deviceId !== dev.id || payload.transferId !== t.id)
      return res.status(404).json({ code: 'transferNotFound' })
    try {
      const finalPath = await transfers.finish(t)
      if (!t.counted) {
        t.counted = true
        devices.touch(dev.id)
        transferOk('phone_to_pc', kindOf(t.mime), t.size)
        license.countFiles(1)
      }
      if (res.destroyed || req.socket.destroyed) transfers.noteUnacked(t.id)
      res.json({ p: sealJSON(key, { ok: true, name: path.basename(finalPath) }, aad(dev.id, 'finish:res')) })
    } catch (e) {
      const err = e as ApiError
      transfers.reportFailure(t, httpStatus(err.code), err.key ?? 'internal')
      res.status(httpStatus(err.code)).json({ code: err.key ?? 'internal' })
    }
  })

  app.post('/api/phone/text', jsonText, phoneAuth('text'), async (req, res) => {
    const { dev, key, payload } = wd(req)
    // texte long : compté comme un transfert, une fois l'envoi vérifié
    // (le corps est déjà arrivé, un seul signe suffit)
    const bodyBytes = Number(req.headers['content-length']) || 0
    if (bodyBytes >= LARGE_TEXT_BYTES) {
      const actKey = `txt:${randomToken(6)}`
      activity.update(actKey, bodyBytes, bodyBytes)
      activity.end(actKey)
    }
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES)
      return res.status(400).json({ code: 'textEmpty' })
    const mode = payload.mode === 'message' ? 'message' : 'clip'
    let copied = false
    if (mode === 'clip') {
      // anti-écho : ce texte vient de l'autre appareil, le surveilleur ne doit
      // pas le renvoyer (retenu avant d'écrire : il peut lire entre les deux)
      const before = lastClip
      lastClip = text
      copied = await clip.write(text).then(
        () => true,
        () => false
      )
      if (!copied && lastClip === text) lastClip = before
    }
    const unkept = cfg.clipSkipSecrets && secretKind(text) !== null
    if (!unkept && cfg.clipHistoryEnabled && clipHistory.add(text, dev.name, cfg)) {
      hub.broadcast('cliphistory-changed', {})
    }
    history.add({
      dir: 'in',
      kind: mode === 'clip' ? 'clip' : 'text',
      preview: unkept ? '' : text.slice(0, 160),
      deviceId: dev.id,
      deviceName: dev.name,
      status: 'ok',
    })
    hub.broadcast('text-received', {
      deviceName: dev.name,
      mode,
      copied,
      text: text.length <= 32_000 ? text : text.slice(0, 32_000),
    })
    devices.touch(dev.id)
    transferOk('phone_to_pc', mode === 'clip' ? 'clipboard' : 'text')
    res.json({ p: sealJSON(key, { ok: true, copied }, aad(dev.id, 'text:res')) })
  })

  // Image copiée sur un ordinateur relié : elle se colle ici. Un ordinateur
  // seulement, jamais un téléphone ; les octets sont vérifiés (un PNG) avant
  // d'aller dans le presse-papiers.
  app.post('/api/phone/clipimage', jsonImage, phoneAuth('clipimage'), (req, res) => {
    const { dev, key, payload } = wd(req)
    if (!dev.link) return res.status(403).json({ code: 'authRefused' })
    const png = typeof payload.png === 'string' && payload.png.length <= (MAX_CLIP_IMAGE * 4) / 3 + 4 ? Buffer.from(payload.png, 'base64') : null
    const thumb = typeof payload.thumb === 'string' && payload.thumb.length < 400_000 && /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(payload.thumb) ? payload.thumb : ''
    const [w, h] = [clampInt(payload.w, 0, 20_000, 0), clampInt(payload.h, 0, 20_000, 0)]
    if (!png || png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.readUInt32BE(16) !== w || png.readUInt32BE(20) !== h || !opts.writeImageToClipboard) return res.status(400).json({ code: 'imageGone' })
    remoteImage = { w, h, until: Date.now() + 10_000 }
    lastImageHash = imageHash(png)
    opts.writeImageToClipboard(png)
    if (cfg.clipHistoryEnabled && clipHistory.addImage(png, thumb, w, h, dev.name, cfg)) hub.broadcast('cliphistory-changed', {})
    devices.touch(dev.id)
    res.json({ p: sealJSON(key, { ok: true }, aad(dev.id, 'clipimage:res')) })
  })

  // Listes que le téléphone relit toutes les 5 à 6 s : une étiquette de
  // version (propre à ce lancement du serveur, pour qu'un redémarrage ne soit
  // jamais pris pour « rien de neuf »). Le téléphone renvoie celle qu'il a
  // (`since`) ; si rien n'a changé, la réponse tient en quelques octets et le
  // téléphone garde sa liste. Une ancienne page sans `since` reçoit toujours
  // la liste complète.
  const bootTag = randomToken(4)
  // réglages qui changent le contenu de ces listes (nom du PC, historique
  // activé ou non, plan) : settingsGen, déclaré plus haut ; on ne suit pas
  // le détail, tout enregistrement compte
  const outboxTag = () => `${bootTag}.${outbox.version}.${settingsGen}`
  const clipTag = () => `${bootTag}.${clipHistory.version}.${settingsGen}`

  app.post('/api/phone/outbox', jsonSmall, phoneAuth('outbox'), (req, res) => {
    const { dev, key, payload } = wd(req)
    devices.touch(dev.id)
    // un texte de la file est « reçu » dès que ce téléphone l'a en main (il
    // s'affiche tel quel) : compté une fois par texte et par téléphone.
    for (const item of outbox.listRaw()) {
      if (item.kind !== 'text' || !outbox.visibleTo(item, dev.id) || textDelivered.has(`${item.id}|${dev.id}`)) continue
      if (textDelivered.size > 2000) textDelivered.clear()
      textDelivered.add(`${item.id}|${dev.id}`)
      transferOk('pc_to_phone', item.origin === 'clipboard' ? 'clipboard' : 'text')
    }
    const v = outboxTag()
    const body: Record<string, unknown> =
      payload.since === v ? { unchanged: true, v } : { desktopName: cfg.deviceName, items: outbox.listForPhone(dev.id), mask: cfg.clipMaskSecrets, v }
    // limite du jour (gratuit seulement) : le téléphone reprend tout seul ce
    // qui attend dès qu'elle se rouvre (Pro débloqué, lendemain)
    const quota = license.quota()
    if (quota) body.quota = quota
    res.json({ p: sealJSON(key, body, aad(dev.id, 'outbox:res')) })
  })

  // Historique du presse-papiers du PC, servi (chiffré) au téléphone appairé :
  // c'est ce qui fait la vraie synchro. La liaison instanceId garantit que seuls
  // TES appareils voient TON presse-papiers, et seulement ceux pour lesquels
  // le partage est activé sur le PC (`shared`). Les miniatures suffisent à
  // l'aperçu ; le chemin disque n'est jamais exposé (clipHistory.list le retire).
  app.post('/api/phone/cliphistory', jsonSmall, phoneAuth('cliphistory'), (req, res) => {
    const { dev, key, payload } = wd(req)
    devices.touch(dev.id)
    const v = clipTag()
    const shared = devices.clipShared(dev.id)
    const on = cfg.clipHistoryEnabled && shared
    // `enabled` faux pour un téléphone sans partage : une page plus ancienne
    // affiche alors une liste vide, jamais l'historique
    const body = payload.since === v ? { unchanged: true, v } : { enabled: on, shared, items: on ? clipView(200) : [], mask: cfg.clipMaskSecrets, me: soleName(dev), v }
    res.json({ p: sealJSON(key, body, aad(dev.id, 'cliphistory:res')) })
  })

  // Envoie une entrée d'historique vers le téléphone (texte -> presse-papiers du
  // téléphone côté client ; image -> file d'attente pour la récupérer en fichier).
  app.post('/api/phone/cliphistory/:id/tophone', jsonSmall, phoneAuth('clip-tophone'), (req, res) => {
    const { dev, key, payload } = wd(req)
    if (!devices.clipShared(dev.id) || !cfg.clipHistoryEnabled) return res.status(403).json({ code: 'clipNotShared' })
    const entry = clipHistory.get(String(req.params.id))
    if (!entry || payload.entryId !== entry.id || !clipVisible(entry.id)) return res.status(404).json({ code: 'entryNotFound' })
    if (entry.kind === 'image' && entry.image) {
      const reserved = reserveUniquePath(outbox.dir, `image-${entry.id}.png`)
      fs.closeSync(reserved.fd)
      try {
        fs.copyFileSync(entry.image.path, reserved.path)
      } catch {
        return res.status(410).json({ code: 'imageGone' })
      }
      const st = fs.statSync(reserved.path)
      // demandée par CE téléphone : lui seul la voit
      outbox.addFile(path.basename(reserved.path), reserved.path, st.size, 'image/png', [dev.id])
      hub.broadcast('outbox-changed', {})
    } else {
      // le texte part dans la réponse et le téléphone le copie aussitôt
      transferOk('pc_to_phone', 'clipboard')
    }
    res.json({ p: sealJSON(key, { ok: true, kind: entry.kind }, aad(dev.id, 'clip-tophone:res')) })
  })

  // Envois de fichiers PC vers téléphone en attente de la confirmation du
  // téléphone, et échecs déjà comptés par le serveur (clé « élément|appareil »).
  // Oubliés au bout d'une heure ; bornés en taille.
  const awaitingPhoneOk = new Map<string, { ts: number; kind: Kind; size?: number }>()
  const serverCountedFail = new Map<string, { ts: number }>()
  const forget = <T extends { ts: number }>(m: Map<string, T>, now: number) => {
    for (const [k, v] of m) if (now - v.ts > 60 * 60 * 1000 || m.size > 500) m.delete(k)
  }

  app.post('/api/phone/outbox/:id/download', jsonSmall, phoneAuth('download'), async (req, res) => {
    const { dev, key, payload } = wd(req)
    const item = outbox.get(String(req.params.id))
    const dlFail = (status: number, code: string) => {
      telemetry.transferFail('pc_to_phone', kindOf(item?.mime), status, code)
      return res.status(status).json({ code })
    }
    // un élément destiné à un autre téléphone répond comme un élément absent
    if (!item || payload.itemId !== item.id || !outbox.visibleTo(item, dev.id)) return dlFail(404, 'itemNotFound')
    if (item.kind !== 'file' || !item.filePath) return dlFail(400, 'notAFile')
    // reprise : première trame voulue (les précédentes sont déjà au téléphone)
    const first = payload.from === undefined ? 0 : Number(payload.from)
    if (!Number.isInteger(first) || first < 0) return dlFail(400, 'badIndex')
    let fh: fs.promises.FileHandle
    let st: fs.Stats
    try {
      fh = await fs.promises.open(item.filePath, 'r')
    } catch {
      return dlFail(410, 'fileGone')
    }
    const closeFile = () => fh.close().catch(() => {})
    try {
      st = await fh.stat()
    } catch {
      await closeFile()
      return dlFail(410, 'fileGone')
    }
    if (!st.isFile()) {
      await closeFile()
      return dlFail(410, 'fileGone')
    }
    const size = st.size
    const frames = Math.ceil(size / DL_FRAME)
    // fichier modifié depuis que le téléphone a lu la liste : elle est remise à
    // jour, et une reprise ne mélange jamais l'ancien et le nouveau
    const tag = outbox.refresh(item, st)
    if ((typeof payload.tag === 'string' && payload.tag !== tag) || first > frames) {
      await closeFile()
      return typeof payload.tag === 'string' && payload.tag !== tag ? dlFail(409, 'fileChanged') : dlFail(400, 'badIndex')
    }
    const dlKey = `${item.id}|${dev.id}`
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Cache-Control', 'no-store')
    // le client se déconnecte (téléphone qui quitte le wifi, onglet fermé) :
    // tout s'arrête, et ce qui attend le réseau est réveillé
    let aborted = false
    let wakeUp: (() => void) | null = null
    const onClose = () => {
      aborted = true
      wakeUp?.()
    }
    res.once('close', onClose)
    // clé propre à CE téléchargement : deux téléphones (ou deux essais) du même
    // fichier ont chacun leur progression
    const actKey = `dl:${randomToken(6)}`
    let sentBytes = Math.min(size, first * DL_FRAME)
    let lastPush = 0
    let completed = false
    // trames lues et chiffrées d'avance, envoyées dans l'ordre
    const ahead: Promise<Uint8Array[]>[] = []
    let queued = 0
    let next = first
    const fill = () => {
      while (ahead.length < DL_AHEAD && next < frames) {
        const n = next++
        const job = sealFromFile(fh.fd, n * DL_FRAME, Math.min(DL_FRAME, size - n * DL_FRAME), key, aad(dev.id, 'dl', `${item.id}|${n}`))
        job.catch(() => {})
        ahead.push(job)
      }
    }
    try {
      for (let n = first; n < frames && !aborted; n++) {
        fill()
        const parts = await ahead.shift()!
        if (aborted) break
        const plain = Math.min(DL_FRAME, size - n * DL_FRAME)
        const len = Buffer.alloc(4)
        len.writeUInt32BE(plain + 40, 0)
        queued++
        res.cork()
        res.write(len)
        parts.forEach((p, i) =>
          res.write(p, (err) => {
            if (!err) freePart(p)
            if (i < parts.length - 1) return
            queued--
            wakeUp?.()
          })
        )
        res.uncork()
        // une trame d'avance dans la file du réseau : il n'en manque jamais
        while (!aborted && queued >= DL_QUEUED) await new Promise<void>((resolve) => (wakeUp = resolve))
        wakeUp = null
        sentBytes += plain
        activity.update(actKey, sentBytes, size)
        // progression et vitesse sur la page du PC, 2 fois par seconde au plus
        const now = Date.now()
        if (now - lastPush > 500) {
          lastPush = now
          hub.broadcast('outbox-progress', { itemId: item.id, bytes: sentBytes, size, deviceName: dev.name })
        }
      }
      if (aborted) return
      // modifié pendant l'envoi : la réponse est coupée net, jamais finie
      // comme si elle était bonne
      const end = await fh.stat()
      if (end.size !== size || end.mtimeMs !== st.mtimeMs) throw new Error('fichier modifié')
      res.end()
      // réussite comptée seulement quand le téléphone confirme avoir tout reçu
      // et déchiffré (/api/phone/report). Re-téléchargement du même fichier par
      // le même téléphone : pas recompté.
      if (!item.downloads[dev.id]) awaitingPhoneOk.set(dlKey, { ts: Date.now(), kind: kindOf(item.mime), size })
      outbox.markDownloaded(item.id, dev.id)
      history.add({
        dir: 'out',
        kind: 'file',
        name: item.name,
        size,
        deviceId: dev.id,
        deviceName: dev.name,
        status: 'ok',
      })
      completed = true
      hub.broadcast('outbox-downloaded', { itemId: item.id, name: item.name, deviceName: dev.name })
    } catch {
      // lecture du disque impossible en cours de route : compté ici, et le
      // signalement que le téléphone enverra pour ce même envoi est ignoré
      if (!aborted) {
        telemetry.transferFail('pc_to_phone', kindOf(item.mime), 500, 'readError')
        serverCountedFail.set(dlKey, { ts: Date.now() })
      }
      if (!res.writableEnded) res.destroy()
    } finally {
      res.off('close', onClose)
      // un fil lit peut-être encore ce fichier : refermé après lui
      void Promise.allSettled(ahead).then(closeFile)
      activity.end(actKey)
      // téléchargement interrompu (téléphone parti, page fermée, morceau
      // refusé) : la page du PC retire sa ligne « Vers iPhone : 42 % »
      if (!completed && lastPush > 0) hub.broadcast('outbox-progress', { itemId: item.id, ended: true })
    }
  })

  // ---------- test de vitesse (« Tester la vitesse » sur le téléphone) ----------
  // Le réseau seul, sans disque ni fichier : des octets aléatoires (rien à
  // cacher, donc envoyés tels quels) vers et depuis un téléphone appairé, dont
  // chaque requête porte une enveloppe authentifiée. Tailles bornées.
  let noise: Buffer | null = null
  app.post('/api/phone/speedtest/down', jsonSmall, phoneAuth('speedtest-down'), (req, res) => {
    const want = Math.floor(Number(wd(req).payload.bytes))
    const total = Number.isFinite(want) ? Math.min(SPEEDTEST_DOWN_MAX, Math.max(1024 * 1024, want)) : 16 * 1024 * 1024
    noise ??= randomBytes(1024 * 1024)
    const block = noise
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Length', String(total))
    let sent = 0
    let closed = false
    res.once('close', () => (closed = true))
    const pump = () => {
      while (!closed && sent < total) {
        const n = Math.min(block.length, total - sent)
        sent += n
        if (!res.write(n === block.length ? block : block.subarray(0, n))) return void res.once('drain', pump)
      }
      if (!closed) res.end()
    }
    pump()
  })

  // envoi : l'enveloppe voyage dans l'en-tête x-wd-auth, vérifiée AVANT de
  // lire le corps ; le corps est compté puis jeté
  app.post('/api/phone/speedtest/up', (req, res) => {
    const dev = devices.get(String(req.headers['x-wd-device'] ?? ''))
    const envelope = String(req.headers['x-wd-auth'] ?? '')
    if (!dev || !envelope) return res.status(403).json({ code: 'authRefused' })
    let payload: Record<string, unknown> | undefined
    for (const cand of devices.candidateKeys(dev.id)) {
      try {
        payload = openFreshJSON<Record<string, unknown>>(cand.key, envelope, aad(dev.id, 'speedtest-up'), nonces)
        break
      } catch {
        // clé suivante
      }
    }
    if (!payload) return res.status(403).json({ code: 'authRefused' })
    const len = Number(req.headers['content-length'])
    if (!Number.isInteger(len) || len <= 0 || len > SPEEDTEST_UP_MAX || payload.bytes !== len)
      return res.status(400).json({ code: 'badRequest' })
    let got = 0
    req.on('data', (c: Buffer) => {
      got += c.length
      if (got > len) req.destroy()
    })
    req.on('end', () => res.json({ received: got }))
  })

  // comment le PC est relié (wifi 2,4/5/6 GHz, débit, signal, ou câble) : lu
  // une fois, à la demande, pour les conseils du test de vitesse
  app.post('/api/phone/speedtest/pc', jsonSmall, phoneAuth('speedtest-pc'), async (req, res) => {
    const { dev, key } = wd(req)
    const read = opts.pcLink ?? pcLink
    const link = await read(req.socket.localAddress).catch((): PcLink => ({ via: 'unknown' }))
    res.json({ p: sealJSON(key, { link }, aad(dev.id, 'speedtest-pc:res')) })
  })

  // Échecs que seul le téléphone voit (fichier trop gros refusé avant envoi,
  // coupure réseau, requête refusée, téléchargement reçu incomplet ou
  // illisible), et confirmation qu'un fichier du PC est bien arrivé : la
  // réussite n'est comptée qu'à ce moment, pour un envoi que le serveur a
  // vraiment terminé, et un échec signalé annule l'attente (jamais réussi ET
  // raté). Authentifié comme le reste de l'API téléphone ; le téléphone ne
  // contacte jamais internet lui-même. Valeurs strictement bornées, aucun
  // texte libre.
  // 'crypto' : le chiffrement du téléphone lui-même a échoué (pas les données)
  const REPORT_REASONS = new Set(['tooBig', 'network', 'incomplete', 'decrypt', 'crypto', 'refused', 'busy'])
  const reportBudget = new Map<string, number[]>()
  app.post('/api/phone/report', jsonSmall, phoneAuth('report'), (req, res) => {
    const { dev, key, payload } = wd(req)
    const direction = payload.direction === 'pc_to_phone' ? 'pc_to_phone' : payload.direction === 'phone_to_pc' ? 'phone_to_pc' : null
    const kind = payload.kind === 'photo' || payload.kind === 'text' || payload.kind === 'clipboard' ? payload.kind : 'file'
    const reason = typeof payload.reason === 'string' && REPORT_REASONS.has(payload.reason) ? payload.reason : null
    const now = Date.now()
    forget(awaitingPhoneOk, now)
    forget(serverCountedFail, now)
    const itemKey = typeof payload.itemId === 'string' ? `${payload.itemId.slice(0, 64)}|${dev.id}` : null
    const waiting = itemKey ? awaitingPhoneOk.get(itemKey) : undefined
    if (payload.event === 'transfer_ok' && direction === 'pc_to_phone' && itemKey && waiting) {
      awaitingPhoneOk.delete(itemKey)
      transferOk('pc_to_phone', waiting.kind, waiting.size)
    }
    const recent = (reportBudget.get(dev.id) ?? []).filter((ts) => now - ts < 60 * 60 * 1000)
    if (payload.event === 'transfer_fail' && direction && reason && recent.length < 30) {
      if (itemKey) awaitingPhoneOk.delete(itemKey)
      // déjà compté par le serveur (lecture du disque impossible) : pas deux fois
      if (!(itemKey && serverCountedFail.delete(itemKey))) {
        recent.push(now)
        telemetry.transferFail(direction as Direction, kind as Kind, 0, reason)
      }
    }
    reportBudget.set(dev.id, recent)
    res.json({ p: sealJSON(key, { ok: true }, aad(dev.id, 'report:res')) })
  })

  // ---------- API Raccourci iOS (jeton simple, voir docs/raccourci-ios.md) ----------

  const rlShortcut = rateLimit(60, 60_000)

  // Le partage par Raccourci est pratique mais NON chiffré (jeton et contenu en
  // clair sur le réseau). On peut le couper : sur un wifi public non fiable, ou
  // si on n'utilise pas cette fonctionnalité.
  app.use('/api/shortcut', (req, res, next) => {
    if (!cfg.shortcutsEnabled)
      return res.status(403).type('text/plain; charset=utf-8').send(st(req, 'srv.shortcutOff'))
    next()
  })

  // appareil en pause (gratuit : un de chaque sorte) : dit clairement
  app.use('/api/shortcut', (req, res, next) => {
    const dev = shortcutDevice(req)
    if (dev && pausedIds().has(dev.id)) return res.status(402).type('text/plain; charset=utf-8').send(st(req, 'err.deviceLimit'))
    next()
  })

  const shortcutDevice = (req: Request): Device | undefined => {
    const token = String(req.query.t ?? '')
    if (token.length < 10) return undefined
    const dev = devices.byShortcutToken(token)
    // même liaison que l'API téléphone : un token lié à un autre PC est ignoré.
    if (dev && dev.instanceId && dev.instanceId !== cfg.instanceId) return undefined
    return dev
  }

  // places encore libres aujourd'hui pour le Raccourci (gratuit) : les
  // transferts déjà commencés par la page du téléphone finiront et comptent
  const shortcutRoom = (): number => {
    const left = license.dailyLeft()
    return Number.isFinite(left) ? Math.max(0, left - transfers.activeCount()) : left
  }
  const shortcutLimited = (req: Request, res: Response) => {
    license.noteRefused()
    res.setHeader('x-flitdrop-daily-limit', String(license.dailyLimit()))
    res.setHeader('x-flitdrop-kept', '0')
    return res.status(402).type('text/plain; charset=utf-8').send(st(req, 'srv.scDailyLimit', { n: license.dailyLimit(), pc: cfg.deviceName }))
  }

  app.post('/api/shortcut/upload', rlShortcut, trackBody('sc', 0, (req) => !!shortcutDevice(req)), async (req, res) => {
    const dev = shortcutDevice(req)
    if (!dev) return res.status(401).type('text/plain; charset=utf-8').send(st(req, 'srv.scBadToken'))
    // limite du jour (gratuit) : rien de possible, refusé avant de lire le
    // moindre octet
    if (shortcutRoom() <= 0) return shortcutLimited(req, res)
    // « Valider chaque fichier » allumé : le Raccourci ne peut pas attendre
    // une validation, il ne contourne donc pas ce réglage
    if (cfg.requireApproval) return res.status(403).type('text/plain; charset=utf-8').send(st(req, 'srv.scApproval', { pc: cfg.deviceName }))
    ensureFolder()
    try {
      const all = await saveMultipartFiles(req, cfg.downloadDir, cfg.maxFileMB * 1024 * 1024)
      if (all.length === 0) {
        telemetry.transferFail('phone_to_pc', 'file', 400, 'noFile')
        return res.status(400).type('text/plain; charset=utf-8').send(st(req, 'srv.scNoFile'))
      }
      // plus de fichiers que de places (jusqu'à 20 par envoi) : les premiers
      // sont gardés, le reste est retiré du disque, comme pour le PC vers le
      // téléphone. Places relues APRÈS la réception (un autre envoi a pu les
      // prendre entre-temps), sans attente jusqu'au compte.
      const room = shortcutRoom()
      const kept = all.slice(0, Math.min(all.length, room))
      for (const f of all.slice(kept.length)) fs.unlink(f.path, () => {})
      if (kept.length === 0) return shortcutLimited(req, res)
      const saved = kept.map(placeByMonth)
      await Promise.all(saved.map((f) => markFromOutside(f.path)))
      const refused = all.length - kept.length
      for (const f of saved) {
        transferOk('phone_to_pc', kindOf(f.mime), f.size)
        const entry = history.add({
          dir: 'in',
          kind: 'file',
          name: f.name,
          size: f.size,
          deviceId: dev.id,
          deviceName: dev.name,
          status: 'ok',
          path: f.path,
        })
        hub.broadcast('transfer-done', { id: randomToken(6), historyId: entry.id, name: f.name, size: f.size, path: f.path, deviceName: dev.name })
      }
      devices.touch(dev.id)
      license.countFiles(saved.length)
      const total = saved.length
      const arrived = total === 1 ? st(req, 'srv.scArrivedOne', { name: saved[0]?.name ?? '', pc: cfg.deviceName }) : st(req, 'srv.scArrivedMany', { n: total, pc: cfg.deviceName })
      res.setHeader('x-flitdrop-kept', String(total))
      if (refused > 0) {
        // la limite du jour est atteinte : dit en clair (le Raccourci affiche
        // le texte), et en en-têtes pour un client qui les lit
        license.noteRefused()
        res.setHeader('x-flitdrop-refused', String(refused))
        res.setHeader('x-flitdrop-daily-limit', String(license.dailyLimit()))
        return res
          .type('text/plain; charset=utf-8')
          .send(arrived + ' ' + tp(reqLang(req), 'srv.scLimitRest', refused, { n: refused, limit: license.dailyLimit(), pc: cfg.deviceName }))
      }
      res.type('text/plain; charset=utf-8').send(arrived)
    } catch (e) {
      const err = e as Error & { code?: number }
      telemetry.transferFail('phone_to_pc', 'file', err.code === 413 ? 413 : 400, err.code === 413 ? 'tooBig' : 'uploadFailed')
      res.status(err.code === 413 ? 413 : 400).type('text/plain; charset=utf-8').send(
        err.code === 413 ? st(req, 'srv.scTooBig', { mb: cfg.maxFileMB }) : st(req, 'srv.scFailed')
      )
    }
  })

  // jeton vérifié AVANT de lire le corps : sans lui, n'importe qui sur le
  // réseau faisait garder 1 Mo en mémoire par requête
  const shortcutAuthFirst = (req: Request, res: Response, next: NextFunction) => {
    if (!shortcutDevice(req)) return res.status(401).type('text/plain; charset=utf-8').send(st(req, 'srv.scBadToken'))
    next()
  }
  app.post('/api/shortcut/text', rlShortcut, shortcutAuthFirst, trackBody('sctxt', LARGE_TEXT_BYTES, (req) => !!shortcutDevice(req)), express.text({ limit: '1mb', type: () => true }), async (req, res) => {
    const dev = shortcutDevice(req)
    if (!dev) return res.status(401).type('text/plain; charset=utf-8').send(st(req, 'srv.scBadToken'))
    const text = typeof req.body === 'string' ? req.body : ''
    if (!text) return res.status(400).type('text/plain; charset=utf-8').send(st(req, 'srv.scNothing'))
    const copied = await clip.write(text).then(
      () => true,
      () => false
    )
    // comme depuis la page du téléphone : pas renvoyé aux téléphones comme une
    // copie faite sur le PC, et noté au nom de l'iPhone
    if (copied) lastClip = text
    const unkept = cfg.clipSkipSecrets && secretKind(text) !== null
    if (!unkept && cfg.clipHistoryEnabled && clipHistory.add(text, dev.name, cfg)) hub.broadcast('cliphistory-changed', {})
    history.add({ dir: 'in', kind: 'clip', preview: unkept ? '' : text.slice(0, 160), deviceId: dev.id, deviceName: dev.name, status: 'ok' })
    hub.broadcast('text-received', { deviceName: dev.name, mode: 'clip', copied, text: text.slice(0, 32_000) })
    devices.touch(dev.id)
    transferOk('phone_to_pc', 'clipboard')
    res.type('text/plain; charset=utf-8').send(st(req, 'srv.scCopied', { pc: cfg.deviceName }))
  })

  app.get('/api/shortcut/clipboard', rlShortcut, async (req, res) => {
    const dev = shortcutDevice(req)
    if (!dev) return res.status(401).type('text/plain; charset=utf-8').send(st(req, 'srv.scBadToken'))
    // même règle que l'historique : seulement un téléphone qui voit le
    // presse-papiers du PC
    if (!devices.clipShared(dev.id)) return res.status(403).type('text/plain; charset=utf-8').send(st(req, 'srv.scClipOff', { pc: cfg.deviceName }))
    // mot de passe marqué par un gestionnaire : rien ne part, rien n'est noté
    if (concealed()) return res.type('text/plain; charset=utf-8').send('')
    const text = await clip.read().catch(() => '')
    history.add({ dir: 'out', kind: 'clip', preview: cfg.clipSkipSecrets && secretKind(text) ? '' : text.slice(0, 160), deviceId: dev.id, deviceName: dev.name, status: 'ok' })
    devices.touch(dev.id)
    if (text) transferOk('pc_to_phone', 'clipboard')
    res.type('text/plain; charset=utf-8').send(text)
  })

  // ---------- API admin (interface du PC, loopback uniquement) ----------

  const admin = express.Router()
  admin.use((req, res, next) => {
    if (!isLoopback(req.socket.remoteAddress)) return res.status(403).json({ code: 'localOnly' })
    // une page d'un autre site local (127.0.0.1 sur un autre port, ou un nom
    // qui pointe ici) ne peut rien demander : seule la page de Flitdrop
    if (!sameSiteOk(req.headers)) return res.status(403).json({ code: 'localOnly' })
    if (!adminOk(req)) return res.status(401).json({ code: 'unauthorized' })
    next()
  })

  let actualPort = wantedPort
  const bestIp = () => localIPv4s()[0]
  // la clé et l'instanceId voyagent dans le FRAGMENT (#), jamais envoyé au réseau
  const pairUrl = (d: Device) => `http://${bestIp() ?? '127.0.0.1'}:${actualPort}/s/#${d.id}.${d.keyB64}.${cfg.instanceId}`

  // état du système signalé par l'app de bureau (vide en CLI et en tests)
  const host: HostState = { macUpdate: null, loginItemNeedsApproval: false }
  const setAutostart = (on: boolean): boolean => {
    if (!opts.autostart) return false
    cfg.autostartAsked = true
    try {
      saveConfig(home, cfg)
    } catch {
      // non critique : la question reviendrait au prochain lancement
    }
    try {
      opts.autostart.set(on)
    } catch {
      // l'état réel est relu juste après
    }
    autostartOn = readAutostart()
    hub.broadcast('host-changed', {})
    return true
  }

  const setHost = (patch: HostPatch): void => {
    let changed = false
    if (patch.macUpdate !== undefined || patch.revealMacUpdate) {
      const src = patch.macUpdate !== undefined ? patch.macUpdate : host.macUpdate
      let v: HostState['macUpdate'] = src && typeof src.version === 'string' ? { version: src.version.slice(0, 40) } : null
      if (v) {
        // même version : on garde le compteur ; vérification à la main : +1
        const reveal = host.macUpdate?.version === v.version ? (host.macUpdate.reveal ?? 0) : 0
        const next = patch.revealMacUpdate ? reveal + 1 : reveal
        if (next > 0) v = { ...v, reveal: next }
      }
      if (JSON.stringify(v) !== JSON.stringify(host.macUpdate)) {
        host.macUpdate = v
        changed = true
      }
    }
    if (typeof patch.loginItemNeedsApproval === 'boolean' && patch.loginItemNeedsApproval !== host.loginItemNeedsApproval) {
      host.loginItemNeedsApproval = patch.loginItemNeedsApproval
      changed = true
    }
    if (changed) hub.broadcast('host-changed', {})
  }

  admin.post('/host/action', jsonSmall, (req, res) => {
    const action = (req.body as { action?: unknown })?.action
    if (typeof action !== 'string' || !(HOST_ACTIONS as readonly string[]).includes(action)) return res.status(400).json({ code: 'internal' })
    if (!opts.onHostAction) return res.status(400).json({ code: 'internal' })
    try {
      opts.onHostAction(action as HostAction)
    } catch {
      return res.status(500).json({ code: 'internal' })
    }
    res.json({ ok: true })
  })

  // ---------- astuces et nouvelles (notes.ts) ----------
  const newsUrl = opts.newsUrl ?? (opts.onHostAction ? NEWS_URL : '')
  const news = newsUrl ? new NewsFeed(newsUrl, () => hub.broadcast('milestone', {})) : null
  /** La petite carte de l'accueil : un mot de l'équipe d'abord, sinon l'astuce
   *  du jour. Rien avant un premier envoi réussi : l'accueil guide déjà. */
  const noteNow = () => {
    if (!cfg.tips || !cfg.firstTransferDone) return null
    const now = Date.now()
    // une seule carte par jour, astuce ou nouvelle
    if (cfg.tipDay === dayKey(now)) return null
    void news?.poll()
    if (news && !news.ready) return null
    const said = pickNews(news?.raw, { lang: resolveLang(cfg.lang, langFrom(systemLocale || Intl.DateTimeFormat().resolvedOptions().locale)), version: VERSION, plan: license.state().plan, installedAt: cfg.installedAt, platform: process.platform, seen: cfg.notesSeen, now })
    if (said) return { type: 'news', ...said }
    const files = history.list(300).filter((e) => e.kind === 'file' && e.status === 'ok')
    const tip = pickTip(
      cfg.notesSeen,
      {
        panel: !!opts.onHostAction && process.platform !== 'linux',
        peek: files.some((e) => e.dir === 'in'),
        menu: !!opts.onDevicesChanged && cfg.shellMenu,
        clip: cfg.clipboardAutoPush && license.fullFeatures(),
        find: files.length >= 8,
        folder: !!opts.revealPath && !cfg.openOnReceive,
      }
    )
    return tip ? { type: 'tip', id: 'tip-' + tip, tip } : null
  }
  admin.post('/note', jsonSmall, (req, res) => {
    const { id, go } = (req.body ?? {}) as { id?: unknown; go?: unknown }
    if (typeof id !== 'string' || !/^[a-z0-9-]{3,44}$/.test(id)) return res.status(400).json({ code: 'internal' })
    const tip = id.startsWith('tip-')
    if (tip && !(TIPS as readonly string[]).includes(id.slice(4))) return res.status(400).json({ code: 'internal' })
    const now = noteNow()
    telemetry.use(tip ? (go === true ? 'tip_go' : 'tip_ok') : go === true ? 'news_go' : 'news_ok')
    if (!cfg.notesSeen.includes(id)) cfg.notesSeen = [...cfg.notesSeen, id].slice(-80)
    cfg.tipDay = dayKey(Date.now())
    saveConfig(home, cfg)
    // le bouton d'une nouvelle : l'adresse vient du fichier lu, jamais de la page
    if (go === true && now?.type === 'news' && now.id === id && 'url' in now && newsLink(now.url)) openExternal(now.url!)
    res.json({ ok: true })
  })
  admin.get('/state', (_req, res) => {
    res.json({
      product: PRODUCT_NAME,
      version: VERSION,
      config: {
        deviceName: cfg.deviceName,
        downloadDir: cfg.downloadDir,
        // dossier choisi mais introuvable (disque débranché)
        lostDir: cfg.lostDir,
        maxFileMB: cfg.maxFileMB,
        requireApproval: cfg.requireApproval,
        clipboardAutoPush: cfg.clipboardAutoPush,
        // installation d'avant la 0.9 : proposé une seule fois
        clipAsk: !cfg.clipAutoAsked && license.fullFeatures() && activeDevices().length > 0 && (!cfg.clipboardAutoPush || devices.computers().some((d) => !d.clipShare)),
        clipHistoryEnabled: cfg.clipHistoryEnabled,
        clipHistoryMaxItems: cfg.clipHistoryMaxItems,
        clipMaskSecrets: cfg.clipMaskSecrets,
        clipSkipSecrets: cfg.clipSkipSecrets,
        clipHistoryMaxDays: cfg.clipHistoryMaxDays,
        theme: cfg.theme,
        skin: cfg.skin,
        lang: cfg.lang,
        shortcutsEnabled: cfg.shortcutsEnabled,
        autoUpdate: cfg.autoUpdate,
        // absent hors app de bureau : pas de clic droit à régler
        sounds: cfg.sounds,
        tips: cfg.tips,
        clickSounds: cfg.clickSounds,
        notifications: cfg.notifications,
        motion: cfg.motion,
        shellMenu: opts.onDevicesChanged ? cfg.shellMenu : undefined,
        openOnReceive: opts.revealPath ? cfg.openOnReceive : undefined,
        showInDock: opts.onHostAction && process.platform === 'darwin' ? cfg.showInDock : undefined,
        basicStats: cfg.basicStats,
        telemetryConsent: cfg.telemetryConsent,
        telemetryAsked: cfg.telemetryAsked,
        basicNoticeShown: cfg.basicNoticeShown,
        autostartAsked: cfg.autostartAsked,
        firstTransferDone: cfg.firstTransferDone,
        sortPhotosByMonth: cfg.sortPhotosByMonth,
        port: actualPort,
      },
      // Flitdrop Pro : plan, limite du jour, carte à montrer (plan « off » :
      // rien d'autre, aucune interface Pro)
      pro: license.state(),
      // petite carte de l'accueil : astuce du jour ou mot de l'équipe
      note: noteNow(),
      // destinataire proposé par défaut quand plusieurs téléphones sont appairés
      sendTo: defaultSendTo(),
      // lancement à l'ouverture de session : null hors app de bureau
      autostart: (autostartOn = readAutostart()),
      // carte « Flitdrop t'aide ? Laisse une note » (installation du Microsoft
      // Store seulement : c'est là que la note compte)
      rate: !!opts.onHostAction && telemetry.channel() === 'store' && ratingDue(cfg),
      // pare-feu de Windows : null hors app de bureau sous Windows
      firewall: opts.firewall
        ? {
            checking: fw.checking,
            repairing: fw.repairing,
            problem: fw.status?.problem ?? null,
            network: fw.status?.network ?? null,
            // « Réparer » est-il utile, et la règle couvrira-t-elle aussi les
            // réseaux publics (la carte le dit avant le clic)
            blocker: fw.status?.blocker ?? null,
            noRule: fw.status?.noRule === true,
            publicToo: !!fw.status?.problem && (repairProfiles(fw.status) & 4) !== 0,
            repair: fw.repair,
            fixed: fw.fixed,
          }
        : null,
      hostname: os.hostname(),
      host,
      ips: localIPv4s(),
      devices: ((paused) => devices.listPublic().map((d) => (paused.has(d.id) ? { ...d, paused: true } : d)))(pausedIds()),
      // tout l'historique gardé : la recherche de la fenêtre y cherche
      history: history.list(300),
      outbox: outbox.listAdmin(),
      // les plus récents ; la fenêtre demande le reste à part (/cliphistory)
      // et seulement quand il a changé
      clipHistory: clipView(CLIP_IN_STATE, clipThumbUrl),
      clipTotal: license.fullFeatures() ? clipHistory.size() : clipView().length,
      clipVersion: clipHistory.version,
      // entrées gardées mais pas montrées (version gratuite)
      clipHidden: license.fullFeatures() ? 0 : Math.max(0, clipHistory.size() - clipView().length),
    })
  })

  // ---------- historique du presse-papiers ----------

  admin.get('/cliphistory', (_req, res) => {
    res.json({ version: clipHistory.version, items: clipView(CLIP_MAX_ITEMS, clipThumbUrl) })
  })
  // un texte long entier (la liste n'en porte que le début)
  admin.get('/cliphistory/:id/text', (req, res) => {
    const entry = clipHistory.get(String(req.params.id))
    if (!entry || entry.kind !== 'text' || !clipVisible(entry.id)) return res.status(404).json({ code: 'entryNotFound' })
    res.json({ text: entry.text })
  })
  admin.get('/clipthumb/:id', (req, res) => {
    const id = String(req.params.id)
    const t = clipVisible(id) ? clipHistory.thumb(id) : null
    if (!t) return res.status(404).end()
    // une image copiée ne change jamais : gardée par la fenêtre
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable')
    res.type(t.type).send(t.data)
  })

  admin.post('/cliphistory/:id/copy', async (req, res) => {
    const entry = clipHistory.get(String(req.params.id))
    if (!entry || !clipVisible(entry.id)) return res.status(404).json({ code: 'entryNotFound' })
    if (entry.kind === 'image' && entry.image) {
      if (!opts.writeImageToClipboard) return res.status(400).json({ code: 'imgCopyUnavailable' })
      try {
        const png = fs.readFileSync(entry.image.path)
        opts.writeImageToClipboard(png)
        lastImageHash = imageHash(png)
      } catch {
        return res.status(410).json({ code: 'imageGone' })
      }
    } else {
      const ok = await clip.write(entry.text).then(
        () => true,
        () => false
      )
      if (!ok) return res.status(500).json({ code: 'clipWriteFailed' })
      lastClip = entry.text
    }
    clipHistory.bump(entry.id)
    hub.broadcast('cliphistory-changed', {})
    res.json({ ok: true })
  })

  admin.post('/cliphistory/:id/tophone', jsonSmall, async (req, res) => {
    const entry = clipHistory.get(String(req.params.id))
    if (!entry || !clipVisible(entry.id)) return res.status(404).json({ code: 'entryNotFound' })
    const to = routeTo((req.body as { to?: unknown } | undefined)?.to)
    if (to === null) return res.status(400).json({ code: 'deviceNotFound' })
    if (entry.kind === 'image' && entry.image) {
      const copy = (): { file: string; size: number } => {
        const reserved = reserveUniquePath(outbox.dir, `image-${entry.id}.png`)
        fs.closeSync(reserved.fd)
        fs.copyFileSync(entry.image!.path, reserved.path)
        return { file: reserved.path, size: fs.statSync(reserved.path).size }
      }
      try {
        if (to.toPhones) {
          const c = copy()
          outbox.addFile(path.basename(c.file), c.file, c.size, 'image/png', to.phones)
        }
        for (const id of to.computers) {
          const c = copy()
          queueFileTo(id, c.file, path.basename(c.file), c.size, true)
        }
      } catch {
        return res.status(410).json({ code: 'imageGone' })
      }
    } else {
      if (to.toPhones) outbox.addText(entry.text, 'clipboard', to.phones)
      const sent = await Promise.all(to.computers.map((id) => sendTextTo(id, entry.text, 'clip')))
      if (!to.toPhones && !sent.some(Boolean)) return res.status(502).json({ code: 'peerUnreachable' })
    }
    if (to.toPhones) hub.broadcast('outbox-changed', {})
    res.json({ ok: true })
  })

  admin.post('/cliphistory/:id/remove', (req, res) => {
    if (!clipVisible(String(req.params.id)) || !clipHistory.remove(String(req.params.id))) return res.status(404).json({ code: 'entryNotFound' })
    hub.broadcast('cliphistory-changed', {})
    res.json({ ok: true })
  })

  // récupérable quelques secondes : « Annuler », dans le message qui suit
  admin.post('/cliphistory/clear', (_req, res) => {
    const removed = clipHistory.clear()
    hub.broadcast('cliphistory-changed', {})
    res.json({ ok: true, removed })
  })
  admin.post('/cliphistory/restore', (_req, res) => {
    const restored = clipHistory.restore()
    clipHistory.purge(cfg)
    if (restored > 0) hub.broadcast('cliphistory-changed', {})
    res.json({ ok: true, restored })
  })

  // « Réinitialiser ce PC » : oublie tous les appareils appairés, vide
  // l'historique du presse-papiers, la file d'envoi et l'historique des
  // transferts, puis fait tourner l'instanceId (invalide définitivement tout
  // appairage restant). Pratique quand on prête / revend la machine.
  admin.post('/reset', (_req, res) => {
    const removed = devices.clear()
    clipHistory.clear(true)
    outbox.clearAll()
    history.clear()
    cfg.instanceId = randomToken(12)
    saveConfig(home, cfg)
    hub.broadcast('device-revoked', { id: 'all' })
    hub.broadcast('cliphistory-changed', {})
    hub.broadcast('outbox-changed', {})
    res.json({ ok: true, removed })
  })

  // Nouveau code d'appairage. `renew` : la fenêtre d'appairage, restée
  // ouverte et visible, remplace son code avant qu'il expire (l'ancien reste
  // valable jusqu'au bout de ses 3 minutes). `ttlMs` : durée de validité.
  admin.post('/pair/new', jsonSmall, (req, res) => {
    const renew = (req.body as { renew?: unknown } | undefined)?.renew === true
    // rouvrir la page d'un téléphone déjà relié, pas en ajouter un
    const again = devices.get(String((req.body as { again?: unknown } | undefined)?.again ?? ''))
    prunePending()
    // un téléphone de plus va peut-être arriver : dès maintenant, ce qui
    // attend « tous » est réservé aux téléphones déjà appairés (le hello le
    // refait pour ce qui arrivera d'ici là)
    const already = activePhones().map((p) => p.id)
    if (already.length > 0) outbox.restrictUntargeted(already)
    const d = devices.create(cfg.instanceId, again && again.status === 'active' && !again.link ? again.id : undefined)
    if (renew) {
      // renouvellement arrivé après la fermeture : un code de plus, sans
      // rouvrir de fenêtre dans les statistiques
      if (pairView) {
        pairView.ids.add(d.id)
        reportQrShown(true)
      }
    } else {
      // fenêtre précédente jamais refermée (page rechargée) : terminée ici
      closePairView()
      pairView = { ids: new Set([d.id]), qrSent: false, scanned: false, openedAt: Date.now(), fwAsked: false }
      telemetry.track('pair_qr_shown')
      syncDiscovery()
    }
    const code = pairCodes.issue(d.id, PENDING_PAIRING_TTL_MS)
    res.json({ deviceId: d.id, url: pairUrl(d), ttlMs: PENDING_PAIRING_TTL_MS, code: formatCode(code) })
  })

  // Ordinateurs Flitdrop du réseau, pendant que la fenêtre d'ajout est ouverte.
  admin.get('/nearby', (_req, res) => {
    syncDiscovery()
    discovery.refresh()
    const known = new Set(devices.computers().flatMap((d) => d.link!.hosts))
    res.json({ items: discovery.list().map((n) => ({ tag: n.tag, name: n.name, platform: n.platform, linked: n.hosts.some((h) => known.has(h)) })) })
  })

  // Code affiché sur l'autre ordinateur. `tag` : celui choisi dans la liste ;
  // `host` : adresse tapée (réseau sans découverte) ; sinon, le seul trouvé.
  admin.post('/peer/pair', jsonSmall, async (req, res) => {
    const body = (req.body ?? {}) as { code?: unknown; host?: unknown; tag?: unknown }
    const near = discovery.list()
    let hosts: string[] = []
    if (typeof body.host === 'string' && body.host.trim()) {
      const h = body.host.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
      hosts = cleanHosts([h.includes(':') ? h : `${h}:${DEFAULT_PORT}`])
    } else if (typeof body.tag === 'string') hosts = near.find((n) => n.tag === body.tag)?.hosts ?? []
    else if (near.length === 1) hosts = near[0]!.hosts
    if (hosts.length === 0) return res.status(400).json({ code: near.length > 1 ? 'peerChoose' : 'peerNotFound' })
    let last = new PeerError('peerUnreachable')
    for (const host of hosts) {
      try {
        const d = await linkTo(host, String(body.code ?? ''))
        return res.json({ ok: true, id: d.id, name: d.name })
      } catch (e) {
        last = e instanceof PeerError ? e : new PeerError('internal')
        if (last.key !== 'peerUnreachable') break
      }
    }
    res.status(last.status >= 400 && last.status < 500 ? last.status : 502).json({ code: last.key })
  })

  // La fenêtre d'appairage est refermée (Fermer, Terminer).
  admin.post('/pair/close', (_req, res) => {
    closePairView()
    syncDiscovery()
    res.json({ ok: true })
  })

  // Lancement à l'ouverture de session : réponse de l'écran d'accueil ou
  // interrupteur des réglages.
  admin.post('/autostart', jsonSmall, (req, res) => {
    const on = (req.body as { enabled?: unknown } | undefined)?.enabled
    if (typeof on !== 'boolean' || !setAutostart(on)) return res.status(400).json({ code: 'internal' })
    res.json({ ok: true, enabled: autostartOn })
  })

  // Pare-feu de Windows. `auto` : demandé par la fenêtre d'appairage après
  // 45 s de QR visible ; accepté seulement si cette fenêtre est bien ouverte
  // depuis ce délai, qu'aucun téléphone n'a ouvert la page, une fois par
  // ouverture. Sans `auto` : « Vérifier à nouveau » dans la carte.
  admin.post('/firewall/check', jsonSmall, (req, res) => {
    if (!opts.firewall) return res.status(400).json({ code: 'internal' })
    const auto = (req.body as { auto?: unknown } | undefined)?.auto === true
    if (fw.checking || fw.repairing) return res.json({ ok: true, started: false })
    if (auto) {
      const now = Date.now()
      const after = opts.firewall.afterMs ?? FIREWALL_CHECK_AFTER_MS
      if (!pairView || pairView.scanned || pairView.fwAsked || now - pairView.openedAt < after) {
        return res.json({ ok: true, started: false })
      }
      pairView.fwAsked = true
      if (fw.lastAutoAt > 0 && now - fw.lastAutoAt < FIREWALL_AUTO_GAP_MS) return res.json({ ok: true, started: false })
      fw.lastAutoAt = now
    }
    void runFirewallCheck(auto ? 'auto' : 'again')
    res.json({ ok: true, started: true })
  })

  // « Réparer » : seulement sur un clic de la personne, et seulement quand la
  // dernière vérification a trouvé un blocage. Windows demande son accord.
  admin.post('/firewall/repair', (_req, res) => {
    // rien à réparer, ou rien qu'une règle puisse réparer (tout bloquer,
    // pare-feu géré par l'entreprise) : pas de demande des droits pour rien
    const status = fw.status
    if (!opts.firewall || !status?.problem || status.blocker) return res.status(400).json({ code: 'internal' })
    if (fw.checking || fw.repairing) return res.json({ ok: true, started: false })
    void runFirewallRepair(status)
    res.json({ ok: true, started: true })
  })

  // Carte de demande de note : « Noter » ouvre la bonne page (choisie par
  // l'app de bureau, jamais une adresse venue de la page), « Plus tard » la
  // reporte une fois.
  admin.post('/rate', jsonSmall, (req, res) => {
    const action = (req.body as { action?: unknown } | undefined)?.action
    if (!opts.onHostAction || !answerRating(cfg, action)) return res.status(400).json({ code: 'internal' })
    try {
      saveConfig(home, cfg)
    } catch {
      // non critique : la carte est déjà cachée pour ce lancement
    }
    if (action === 'rate') {
      try {
        opts.onHostAction('openReview')
      } catch {
        // page impossible à ouvrir : la carte ne revient pas pour autant
      }
    }
    hub.broadcast('milestone', {})
    res.json({ ok: true })
  })

  admin.get('/pair/:id/qr.svg', async (req, res) => {
    const d = devices.get(String(req.params.id))
    if (!d || d.status !== 'pending') return res.status(404).json({ code: 'pairingNotFound' })
    const svg = await QRCode.toString(pairUrl(d), {
      type: 'svg',
      margin: 1,
      width: 560,
      errorCorrectionLevel: 'M',
      color: { dark: '#0d1220ff', light: '#ffffffff' },
    })
    res.type('image/svg+xml').setHeader('Cache-Control', 'no-store')
    res.send(svg)
  })

  admin.post('/device/:id/rename', jsonSmall, (req, res) => {
    const name = typeof (req.body as { name?: unknown })?.name === 'string' ? (req.body as { name: string }).name : ''
    if (!name.trim()) return res.status(400).json({ code: 'emptyName' })
    if (!devices.rename(String(req.params.id), name.trim())) return res.status(404).json({ code: 'deviceNotFound' })
    devicesChanged()
    res.json({ ok: true })
  })

  // Partage du presse-papiers du PC avec UN téléphone (historique, envoi
  // automatique, Raccourci). Appliqué par le serveur à chaque requête.
  admin.post('/device/:id/clipshare', jsonSmall, (req, res) => {
    const on = (req.body as { enabled?: unknown } | undefined)?.enabled
    if (typeof on !== 'boolean') return res.status(400).json({ code: 'internal' })
    if (!devices.setClipShare(String(req.params.id), on)) return res.status(404).json({ code: 'deviceNotFound' })
    // la liste du presse-papiers de ce téléphone est à relire
    settingsGen++
    hub.broadcast('settings-changed', {})
    res.json({ ok: true })
  })

  admin.post('/device/:id/revoke', (req, res) => {
    const gone = devices.get(String(req.params.id))
    // un ordinateur : prévenu, pour que la liaison parte des deux côtés
    if (gone?.link) void clientFor(gone).client.bye().catch(() => {})
    if (!devices.revoke(String(req.params.id))) return res.status(404).json({ code: 'deviceNotFound' })
    void transfers.dropDevice(String(req.params.id))
    hub.broadcast('device-revoked', { id: String(req.params.id) })
    devicesChanged()
    res.json({ ok: true })
  })

  admin.post('/outbox/text', jsonText, async (req, res) => {
    const text = typeof (req.body as { text?: unknown })?.text === 'string' ? (req.body as { text: string }).text : ''
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return res.status(400).json({ code: 'textEmpty' })
    const to = routeTo((req.body as { to?: unknown }).to)
    if (to === null) return res.status(400).json({ code: 'deviceNotFound' })
    const item = to.toPhones ? outbox.addText(text, 'text', to.phones) : null
    if (item) hub.broadcast('outbox-changed', {})
    // un texte va droit dans le presse-papiers de l'autre ordinateur
    const sent = await Promise.all(to.computers.map((id) => sendTextTo(id, text, 'clip')))
    if (!item && !sent.some(Boolean)) return res.status(502).json({ code: 'peerUnreachable' })
    res.json({ ok: true, id: item?.id, sent: sent.filter(Boolean).length })
  })

  admin.post('/outbox/file', async (req, res) => {
    // destinataire dans l'adresse (?to=) : le corps est le fichier lui-même
    const to = routeTo(typeof req.query.to === 'string' ? req.query.to : undefined)
    if (to === null) return res.status(400).json({ code: 'deviceNotFound' })
    // limite du jour (gratuit) : les fichiers du PC vers le téléphone
    // comptent aussi. Rien de possible : refusé avant de lire le moindre octet.
    if (license.dailyLeft() <= 0) {
      license.noteRefused()
      return res.status(402).json({ code: 'dailyLimit', ...license.limitBody() })
    }
    try {
      const saved = await saveMultipartFiles(req, outbox.dir, cfg.maxFileMB * 1024 * 1024)
      // plus de fichiers que de places : les premiers passent, le reste est
      // retiré (la personne le renverra demain ou après le déblocage)
      const room = license.dailyLeft()
      const kept = saved.slice(0, Math.min(saved.length, room))
      for (const f of saved.slice(kept.length)) fs.unlink(f.path, () => {})
      const items = to.toPhones ? kept.map((f) => outbox.addFile(f.name, f.path, f.size, f.mime, to.phones)) : []
      for (const f of kept)
        for (const [i, id] of to.computers.entries()) {
          // la file des téléphones efface sa copie quand elle veut, et chaque
          // ordinateur avance à son rythme : chacun la sienne
          const own = !to.toPhones && i === 0
          const file = own ? f.path : `${f.path}.${randomToken(4)}.peer`
          if (!own) await fs.promises.copyFile(f.path, file)
          queueFileTo(id, file, f.name, f.size, true)
        }
      license.countFiles(kept.length)
      const refused = saved.length - kept.length
      if (refused > 0) license.noteRefused()
      if (items.length > 0) hub.broadcast('outbox-changed', {})
      res.json(refused > 0 ? { ok: true, ids: items.map((i) => i.id), refused, limit: license.dailyLimit() } : { ok: true, ids: items.map((i) => i.id) })
    } catch (e) {
      const err = e as Error & { code?: number }
      res.status(err.code === 413 ? 413 : 400).json({ code: err.code === 413 ? 'tooBig' : 'internal' })
    }
  })

  admin.post('/outbox/:id/remove', (req, res) => {
    if (!outbox.remove(String(req.params.id))) return res.status(404).json({ code: 'itemNotFound' })
    hub.broadcast('outbox-changed', {})
    res.json({ ok: true })
  })

  admin.post('/clipboard/push', jsonSmall, async (req, res) => {
    const to = routeTo((req.body as { to?: unknown } | undefined)?.to)
    if (to === null) return res.status(400).json({ code: 'deviceNotFound' })
    // un mot de passe marqué par un gestionnaire ne part jamais d'office : on
    // peut toujours le coller dans « Envoyer un texte » si on le veut vraiment
    if (concealed()) return res.status(400).json({ code: 'clipboardConcealed' })
    const text = await clip.read().catch(() => '')
    if (!text) return res.status(400).json({ code: 'clipboardEmpty' })
    const item = to.toPhones ? outbox.addText(text.slice(0, MAX_TEXT_BYTES), 'clipboard', to.phones) : null
    if (item) hub.broadcast('outbox-changed', {})
    const sent = await Promise.all(to.computers.map((id) => sendTextTo(id, text.slice(0, MAX_TEXT_BYTES), 'clip')))
    if (!item && !sent.some(Boolean)) return res.status(502).json({ code: 'peerUnreachable' })
    res.json({ ok: true, id: item?.id, preview: text.slice(0, 120) })
  })

  // ce que l'ordinateur peut supporter : les réglages s'y adaptent
  admin.get('/machine', async (_req, res) => {
    const disk = await transfers.diskSpace(existing(cfg.downloadDir))
    if (disk) diskFree = disk.free
    res.json({
      ram: os.totalmem(),
      cores: os.cpus().length,
      disk,
      clip: clipHistory.usage(),
      clipMax: CLIP_MAX_ITEMS,
      folder: { path: cfg.downloadDir, standard: defaultDownloadDir(), home: os.homedir() },
      canPick: !!opts.pickFolder,
    })
  })
  // « Changer » : le sélecteur du système. Le dossier choisi est essayé (un
  // fichier écrit puis effacé) avant d'être retenu. « Racine » d'un disque,
  // bureau, documents : un sous-dossier Flitdrop, pour ne rien mélanger.
  admin.post('/pick-folder', jsonSmall, async (req, res) => {
    const standard = (req.body as { standard?: unknown } | undefined)?.standard === true
    if (!standard && !opts.pickFolder) return res.status(400).json({ code: 'internal' })
    const picked = standard ? defaultDownloadDir() : await opts.pickFolder!(existing(cfg.downloadDir)).catch(() => null)
    if (!picked) return res.json({ ok: true, changed: false, dir: cfg.downloadDir })
    const dir = receptionFolder(picked)
    const bad = await tryFolder(dir)
    if (bad) return res.status(400).json({ code: bad })
    const changed = dir !== cfg.downloadDir
    cfg.downloadDir = dir
    cfg.lostDir = ''
    saveConfig(home, cfg)
    if (changed) {
      telemetry.use('folder_change')
      telemetry.track('settings_changed', { key: 'downloadDir' })
      hub.broadcast('settings-changed', {})
    }
    res.json({ ok: true, changed, dir })
  })

  admin.post('/open-folder', (_req, res) => {
    telemetry.use('folder_open')
    ensureFolder()
    if (opts.openPath) opts.openPath(cfg.downloadDir)
    else {
      const child = spawn(systemOpener(), [cfg.downloadDir], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
    }
    res.json({ ok: true })
  })

  // fichier reçu, désigné par sa ligne d'historique (jamais par un chemin venu
  // de la page) : « Ouvrir » l'ouvre avec son application habituelle, seulement
  // pour les photos, vidéos, sons et documents ; un programme ou un script n'est
  // jamais lancé d'un clic, il est montré dans son dossier.
  const receivedFile = (id: unknown): { path: string; name: string; st: fs.Stats } | null => {
    const e = typeof id === 'string' ? history.list(300).find((x) => x.id === id) : undefined
    if (!e || e.dir !== 'in' || e.kind !== 'file' || e.status !== 'ok' || !e.path || !path.isAbsolute(e.path)) return null
    try {
      const st = fs.statSync(e.path)
      return st.isFile() ? { path: e.path, name: e.name ?? path.basename(e.path), st } : null
    } catch {
      return null
    }
  }
  admin.post('/open-received', jsonSmall, (req, res) => {
    const body = (req.body ?? {}) as { id?: unknown; reveal?: unknown }
    const f = receivedFile(body.id)
    if (!f) return res.status(404).json({ code: 'fileGone' })
    const open = body.reveal !== true && opensDirectly(f.path)
    if (open && opts.openPath) opts.openPath(f.path)
    else if (!open && opts.revealPath) opts.revealPath(f.path)
    else {
      const [cmd, args] = open ? [systemOpener(), [f.path]] : revealCommand(f.path)
      const child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
    }
    res.json({ ok: true, opened: open })
  })

  // Aperçu d'un fichier reçu (barre d'espace) : celui du système quand il
  // existe (Coup d'œil du Mac), sinon la fenêtre le dessine elle-même à partir
  // de /received/:id. `view` dit comment.
  const viewOf = (file: string): string => {
    const type = PREVIEW_TYPES[path.extname(file).slice(1).toLowerCase()]
    return type ? (type === 'application/pdf' ? 'pdf' : type.split('/')[0]!) : PREVIEW_TEXT.test(file) ? 'text' : isMedia(undefined, file) && opts.thumbnail ? 'thumb' : 'none'
  }
  /** Image copiée, désignée par « clip-<id> ». */
  const clipImage = (id: unknown) => {
    const e = typeof id === 'string' && id.startsWith('clip-') && clipVisible(id.slice(5)) ? clipHistory.get(id.slice(5)) : undefined
    return e?.kind === 'image' && e.image && fs.existsSync(e.image.path) ? { ...e, image: e.image } : null
  }
  admin.post('/preview', jsonSmall, (req, res) => {
    const { id, big } = (req.body ?? {}) as { id?: unknown; big?: unknown }
    const img = clipImage(id)
    const f = img ? { path: img.image.path, name: 'Image.png', st: { size: img.image.bytes ?? 0 } } : receivedFile(id)
    if (!f) return res.status(404).json({ code: 'fileGone' })
    telemetry.use('preview')
    // « Voir en grand » du panneau : toujours notre fenêtre, le panneau qui
    // l'a demandé se ferme (Coup d'oeil de macOS partirait avec lui)
    if (opts.previewPath && !(big === true && opts.openViewer)) {
      opts.previewPath(f.path, f.name)
      return res.json({ ok: true, view: 'system' })
    }
    if (opts.openViewer) {
      opts.openViewer(`/app/viewer.html?id=${encodeURIComponent(String(id))}`)
      return res.json({ ok: true, view: 'window' })
    }
    res.json({ ok: true, view: viewOf(f.path), name: f.name, size: f.st.size })
  })
  // ce que la fenêtre d'aperçu montre : le fichier, et ses voisins aux flèches
  // (photos et vidéos ensemble, les autres fichiers entre eux)
  // panneau de l'icône de la barre : les derniers fichiers reçus encore là
  admin.get('/panel', (_req, res) => {
    const items: object[] = []
    for (const e of history.list(300)) {
      const f = e.dir === 'in' && e.kind === 'file' ? receivedFile(e.id) : null
      if (!f) continue
      const view = viewOf(f.path)
      const enc = encodeURIComponent(e.id)
      items.push({ id: e.id, name: f.name, ts: e.ts, size: f.st.size, device: e.deviceName, media: isMedia(undefined, f.path), view, src: view === 'thumb' ? `/api/admin/thumb/${enc}?big=1` : `/api/admin/received/${enc}` })
    }
    const { plan, used, limit, trialDaysLeft } = license.state()
    res.json({ lang: cfg.lang, theme: cfg.theme, devices: activeDevices().map((d) => ({ id: d.id, name: d.name })), items, pro: { plan, used, limit, trialDaysLeft } })
  })
  admin.get('/viewer/:id', (req, res) => {
    const id = String(req.params.id)
    const base = { lang: cfg.lang, theme: cfg.theme }
    if (clipImage(id)) {
      const items = clipHistory
        .list(CLIP_MAX_ITEMS, clipThumbUrl)
        .filter((e) => e.kind === 'image' && clipVisible(e.id))
        .map((e) => ({ id: 'clip-' + e.id, name: 'Image.png', ts: e.ts, device: e.source === 'pc' ? undefined : e.source, dir: 'in', view: 'image', src: `/api/admin/clipimg/${e.id}`, canCopy: !!opts.writeImageToClipboard, clip: true }))
      return res.json({ ...base, items, index: Math.max(0, items.findIndex((x) => x.id === id)) })
    }
    const f = receivedFile(id)
    if (!f) return res.status(404).json({ code: 'fileGone' })
    const media = isMedia(undefined, f.path)
    const items = history
      .list(300)
      .filter((e) => e.dir === 'in' && e.kind === 'file' && e.status === 'ok' && isMedia(undefined, e.path ?? '') === media)
      .flatMap((e) => {
        const g = receivedFile(e.id)
        if (!g) return []
        const view = viewOf(g.path)
        const enc = encodeURIComponent(e.id)
        return [{ id: e.id, name: g.name, size: g.st.size, ts: e.ts, device: e.deviceName, dir: 'in', view, src: view === 'thumb' ? `/api/admin/thumb/${enc}?big=1` : `/api/admin/received/${enc}`, canCopy: !!opts.writeImageToClipboard && /\.(png|jpe?g)$/i.test(g.path) }]
      })
    res.json({ ...base, items, index: Math.max(0, items.findIndex((x) => x.id === id)) })
  })
  admin.get('/clipimg/:id', (req, res) => {
    const img = clipImage('clip-' + String(req.params.id))
    if (!img) return res.status(404).end()
    res.setHeader('Content-Security-Policy', CSP_PREVIEW)
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable')
    res.type('image/png')
    fs.createReadStream(img.image.path).on('error', () => res.destroy()).pipe(res)
  })
  admin.post('/copy-image', jsonSmall, async (req, res) => {
    const id = (req.body as { id?: unknown } | undefined)?.id
    const file = clipImage(id)?.image.path ?? receivedFile(id)?.path
    if (!file || !/\.(png|jpe?g)$/i.test(file)) return res.status(404).json({ code: 'fileGone' })
    if (!opts.writeImageToClipboard) return res.status(400).json({ code: 'imgCopyUnavailable' })
    try {
      opts.writeImageToClipboard(await fs.promises.readFile(file))
    } catch {
      return res.status(410).json({ code: 'imageGone' })
    }
    res.json({ ok: true })
  })
  admin.get('/received/:id', (req, res) => {
    const f = receivedFile(String(req.params.id))
    if (!f) return res.status(404).end()
    res.setHeader('Content-Security-Policy', CSP_PREVIEW)
    res.setHeader('Cache-Control', 'private, no-store')
    const type = PREVIEW_TYPES[path.extname(f.path).slice(1).toLowerCase()]
    if (type) {
      // lecture par morceaux (Range) : une vidéo de 4 Go démarre tout de suite
      res.type(type)
      return res.sendFile(f.path, { dotfiles: 'allow', cacheControl: false }, (err) => {
        if (err && !res.headersSent) res.status(404).end()
      })
    }
    if (!PREVIEW_TEXT.test(f.path)) return res.status(415).end()
    res.type('text/plain; charset=utf-8')
    fs.createReadStream(f.path, { end: PREVIEW_TEXT_MAX - 1 }).on('error', () => res.destroy()).pipe(res)
  })

  // Miniature d'une photo ou d'une vidéo reçue, pour la barre latérale et
  // l'historique : celle du système (app de bureau : HEIC, vidéos), sinon le
  // fichier lui-même quand le navigateur sait l'afficher. Gardée en mémoire.
  const THUMB_ROOM = 24 * 1024 * 1024
  const thumbCache = new Map<string, Buffer>()
  let thumbBytes = 0
  const imageType = (b: Buffer) => (b[0] === 0xff ? 'jpeg' : 'png')
  admin.get('/thumb/:id', async (req, res) => {
    const f = receivedFile(String(req.params.id))
    if (!f || !isMedia(undefined, f.path)) return res.status(404).end()
    // 160 : listes ; 480 : galerie ; 2560 : aperçu d'un HEIC
    const px = req.query.big === '1' ? 2560 : req.query.s === '480' ? 480 : 160
    res.setHeader('Cache-Control', 'private, max-age=86400')
    const cacheKey = `${req.params.id}|${px}|${f.st.mtimeMs}|${f.st.size}`
    const hit = thumbCache.get(cacheKey)
    if (hit) return res.type(imageType(hit)).send(hit)
    if (opts.thumbnail) {
      const pic = await opts.thumbnail(f.path, px).catch(() => null)
      if (pic && pic.length > 0) {
        if (px < 2560) {
          thumbCache.set(cacheKey, pic)
          thumbBytes += pic.length
          for (const [k, v] of thumbCache) {
            if (thumbBytes <= THUMB_ROOM) break
            thumbCache.delete(k)
            thumbBytes -= v.length
          }
        }
        return res.type(imageType(pic)).send(pic)
      }
    }
    const ext = /\.(jpe?g|png|gif|webp|avif|bmp)$/i.exec(f.path)?.[1]?.toLowerCase()
    if (!ext || f.st.size > 40 * 1024 * 1024) return res.status(404).end()
    res.type(ext === 'jpg' ? 'jpeg' : ext)
    fs.createReadStream(f.path).on('error', () => res.destroy()).pipe(res)
  })

  // Titre d'une vidéo YouTube copiée ou reçue, à côté de sa vignette. Seule
  // cette adresse fixe est jointe, sans cookie ; l'identifiant est vérifié.
  const ytTitles = new Map<string, string>()
  admin.get('/youtube/:id', async (req, res) => {
    const id = String(req.params.id)
    if (!/^[\w-]{11}$/.test(id)) return res.status(400).end()
    let title = ytTitles.get(id)
    if (title === undefined) {
      try {
        const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`, { signal: AbortSignal.timeout(4000), redirect: 'error' })
        const j = r.ok ? ((await r.json()) as { title?: unknown }) : {}
        title = typeof j.title === 'string' ? j.title.slice(0, 200) : ''
        ytTitles.set(id, title)
        if (ytTitles.size > 300) ytTitles.delete(ytTitles.keys().next().value as string)
      } catch {
        title = ''
      }
    }
    res.json({ title })
  })

  admin.post('/open-url', jsonSmall, (req, res) => {
    const url = typeof (req.body as { url?: unknown })?.url === 'string' ? (req.body as { url: string }).url.trim() : ''
    // uniquement http(s) : on n'ouvre pas file:, javascript:, etc.
    // ni virgule, guillemet, barre oblique inverse ou accent circonflexe :
    // explorer.exe (Windows) a sa propre syntaxe d'arguments
    if (!/^https?:\/\/[^\s,"\\^<>|]+$/i.test(url) || url.length > 2048) return res.status(400).json({ code: 'badLink' })
    let href = url
    try {
      href = new URL(url).href
    } catch {
      return res.status(400).json({ code: 'badLink' })
    }
    if (opts.openLink) opts.openLink(href)
    else {
      // le lien est passé en argument unique, jamais interprété par un shell
      const child = spawn(systemOpener(), [href], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
    }
    res.json({ ok: true })
  })

  admin.post('/approve', jsonSmall, (req, res) => {
    const body = req.body as { id?: unknown; accept?: unknown }
    const cb = typeof body.id === 'string' ? pendingApprovals.get(body.id) : undefined
    if (!cb) return res.status(404).json({ code: 'requestExpired' })
    cb(body.accept === true)
    res.json({ ok: true })
  })

  admin.post('/settings', jsonSmall, (req, res) => {
    const body = req.body as Partial<Config>
    // les listes du téléphone (nom du PC, historique activé) sont à relire,
    // même si la requête échoue plus bas après un premier changement
    settingsGen++
    // instantané pour savoir quels réglages ont VRAIMENT changé (statistiques :
    // on n'envoie que le nom du réglage, jamais sa valeur)
    const before: Record<string, unknown> = { ...cfg }
    let secretsRemoved = 0
    if (typeof body.deviceName === 'string' && body.deviceName.trim()) cfg.deviceName = body.deviceName.trim().slice(0, 40)
    if (typeof body.downloadDir === 'string' && body.downloadDir.trim()) {
      const dir = body.downloadDir.trim()
      if (!path.isAbsolute(dir)) return res.status(400).json({ code: 'badFolderPath' })
      try {
        fs.mkdirSync(dir, { recursive: true })
      } catch {
        return res.status(400).json({ code: 'cannotCreateFolder' })
      }
      cfg.downloadDir = dir
    }
    if (body.maxFileMB !== undefined) cfg.maxFileMB = clampInt(body.maxFileMB, 1, 128 * 1024, cfg.maxFileMB)
    if (typeof body.requireApproval === 'boolean') cfg.requireApproval = body.requireApproval
    if (typeof body.clipboardAutoPush === 'boolean') {
      // coupé par la personne elle-même : un achat ne le rallumera pas
      if (cfg.clipboardAutoPush && !body.clipboardAutoPush) cfg.clipboardAutoPushOffByUser = true
      cfg.clipAutoAsked = true
      // rallumé : « tous mes ordinateurs » est ce que dit le réglage
      if (body.clipboardAutoPush) for (const d of devices.computers()) devices.setClipShare(d.id, true)
      cfg.clipboardAutoPush = body.clipboardAutoPush
      // en (ré)activant, on prend l'état courant comme référence pour ne pas
      // pousser d'un coup le contenu déjà présent dans le presse-papiers.
      if (cfg.clipboardAutoPush) clip.read().then((t) => (lastClip = t)).catch(() => {})
    }
    if (typeof body.clipHistoryEnabled === 'boolean') {
      cfg.clipHistoryEnabled = body.clipHistoryEnabled
      if (cfg.clipHistoryEnabled) clip.read().then((t) => (lastClip = t)).catch(() => {})
    }
    if (typeof body.clipMaskSecrets === 'boolean') cfg.clipMaskSecrets = body.clipMaskSecrets
    if (typeof body.clipSkipSecrets === 'boolean') {
      // ceux déjà gardés partent aussi (récupérables quelques secondes)
      if (body.clipSkipSecrets && !cfg.clipSkipSecrets) secretsRemoved = clipHistory.removeSecrets()
      cfg.clipSkipSecrets = body.clipSkipSecrets
      if (secretsRemoved > 0) hub.broadcast('cliphistory-changed', {})
    }
    if (body.clipHistoryMaxItems !== undefined) {
      cfg.clipHistoryMaxItems = clampInt(body.clipHistoryMaxItems, 10, CLIP_MAX_ITEMS, cfg.clipHistoryMaxItems)
      clipHistory.purge(cfg)
    }
    if (body.clipHistoryMaxDays !== undefined) {
      cfg.clipHistoryMaxDays = clampInt(body.clipHistoryMaxDays, 1, 90, cfg.clipHistoryMaxDays)
      clipHistory.purge(cfg)
    }
    if (body.theme === 'system' || body.theme === 'light' || body.theme === 'dark') cfg.theme = body.theme
    if (body.skin === 'auto' || body.skin === 'apple' || body.skin === 'windows') cfg.skin = body.skin
    if (body.lang === 'auto' || body.lang === 'fr' || body.lang === 'en' || body.lang === 'de') cfg.lang = body.lang
    if (typeof body.shortcutsEnabled === 'boolean') cfg.shortcutsEnabled = body.shortcutsEnabled
    if (typeof body.sortPhotosByMonth === 'boolean') cfg.sortPhotosByMonth = body.sortPhotosByMonth
    if (typeof body.autoUpdate === 'boolean') cfg.autoUpdate = body.autoUpdate
    if (typeof body.shellMenu === 'boolean') cfg.shellMenu = body.shellMenu
    if (typeof body.sounds === 'boolean') cfg.sounds = body.sounds
    if (typeof body.tips === 'boolean') cfg.tips = body.tips
    if (typeof body.clickSounds === 'boolean') cfg.clickSounds = body.clickSounds
    if (typeof body.notifications === 'boolean') cfg.notifications = body.notifications
    if (typeof body.openOnReceive === 'boolean') cfg.openOnReceive = body.openOnReceive
    if (typeof body.showInDock === 'boolean') cfg.showInDock = body.showInDock
    if (body.motion === 'auto' || body.motion === 'full' || body.motion === 'reduced') cfg.motion = body.motion
    if (typeof body.basicStats === 'boolean' || typeof body.telemetryConsent === 'boolean') {
      const basic = typeof body.basicStats === 'boolean' ? body.basicStats : cfg.basicStats
      // couper la base coupe aussi le détaillé, sauf « oui » explicite dans la même requête
      const full = typeof body.telemetryConsent === 'boolean' ? body.telemetryConsent : basic === false ? false : cfg.telemetryConsent
      applyTelemetryChoice(basic, full)
    }
    saveConfig(home, cfg)
    if (cfg.basicNoticeShown) telemetry.noticeShown()
    for (const k of SETTINGS_KEYS) if (before[k] !== (cfg as unknown as Record<string, unknown>)[k]) telemetry.track('settings_changed', { key: k })
    hub.broadcast('settings-changed', {})
    try {
      opts.onSettingsChanged?.()
    } catch {
      // non critique
    }
    res.json({ ok: true, secretsRemoved })
  })

  // Les deux niveaux sont liés : détaillé implique de base, couper la base
  // coupe tout. Répondre (oui, non, réglages) vaut réponse à la question.
  const applyTelemetryChoice = (basic: boolean, full: boolean) => {
    cfg.telemetryConsent = full
    cfg.basicStats = basic || full
    cfg.telemetryAsked = true
    // répondre suppose d'avoir lu la question : l'annonce a été vue
    cfg.basicNoticeShown = true
  }

  // Choix explicite « Aider à améliorer Flitdrop ? » (accueil, carte, réglages).
  admin.post('/telemetry/choice', jsonSmall, (req, res) => {
    const body = req.body as { choice?: unknown; where?: unknown }
    const choice = body.choice === 'full' || body.choice === 'basic_only' || body.choice === 'none' ? body.choice : null
    const where = body.where === 'welcome' || body.where === 'prompt' || body.where === 'settings' ? body.where : null
    if (!choice || !where) return res.status(400).json({ code: 'internal' })
    applyTelemetryChoice(choice !== 'none', choice === 'full')
    saveConfig(home, cfg)
    // événement détaillé : ne part QUE si la personne vient de dire oui
    telemetry.track('telemetry_choice', { choice, where })
    telemetry.noticeShown()
    hub.broadcast('settings-changed', {})
    res.json({ ok: true })
  })

  // L'interface signale qu'elle vient d'afficher (fenêtre visible) le texte qui
  // annonce les statistiques de base : c'est seulement à partir de là qu'elles
  // partent. Jusque-là, lancement et actif du jour restent en attente.
  admin.post('/telemetry/notice', (_req, res) => {
    telemetry.noticeShown()
    res.json({ ok: true })
  })

  // Gestes et durées comptés par la page, par petits lots (voir usage.ts)
  admin.post('/telemetry/use', jsonSmall, (req, res) => {
    const b = req.body as { n?: unknown; m?: unknown; screen?: unknown }
    const each = (o: unknown, f: (k: string, v: number) => void) => {
      if (o && typeof o === 'object') for (const [k, v] of Object.entries(o).slice(0, 60)) if (typeof v === 'number') f(k, v)
    }
    each(b.n, (k, v) => telemetry.use(k, v))
    each(b.m, (k, v) => telemetry.measure(k, v))
    if (Array.isArray(b.screen)) telemetry.screen(Number(b.screen[0]), Number(b.screen[1]))
    res.json({ ok: true })
  })

  // Événements d'interface du PC (écran d'accueil, historique…) et erreurs de
  // la page. Liste fermée ; le niveau détaillé est exigé par le module.
  admin.post('/telemetry/event', jsonSmall, (req, res) => {
    const body = req.body as { event?: unknown; error?: { type?: unknown; message?: unknown; stack?: unknown } }
    if (body.event === '$exception' && body.error && typeof body.error === 'object') {
      const e = body.error
      telemetry.exception(
        {
          name: typeof e.type === 'string' ? e.type : 'Error',
          message: typeof e.message === 'string' ? e.message.slice(0, 2000) : '',
          stack: typeof e.stack === 'string' ? e.stack.slice(0, 8000) : '',
        },
        'desktop',
        false
      )
    } else if (typeof body.event === 'string' && UI_EVENTS.has(body.event)) {
      telemetry.track(body.event)
    }
    res.json({ ok: true })
  })

  // ---------- Flitdrop Pro (fenêtre du PC) ----------
  // Tout passe par le serveur local : la page ne joint jamais internet, et
  // l'adresse d'achat est construite ici, jamais reçue de la page.

  const CHECKOUT_WHERE = new Set<CheckoutWhere>(['limit', 'trial', 'settings'])
  admin.post('/pro/checkout', jsonSmall, (req, res) => {
    const body = req.body as { where?: unknown; reopen?: unknown } | undefined
    const where = typeof body?.where === 'string' && CHECKOUT_WHERE.has(body.where as CheckoutWhere) ? (body.where as CheckoutWhere) : 'settings'
    const r = license.checkout(where, body?.reopen === true)
    if (!r.ok) return res.status(400).json({ code: 'internal' })
    res.json({ ok: true })
  })

  // « En attente du paiement » visible : la page demande toutes les 5 s
  // (30 minutes au plus) ; « J'ai payé » : manual. Le module espace lui-même
  // les vraies requêtes vers flitdrop.com.
  admin.post('/pro/claim', jsonSmall, async (req, res) => {
    const manual = (req.body as { manual?: unknown } | undefined)?.manual === true
    const status = await license.claim(manual).catch(() => 'offline' as const)
    res.json({ ok: true, status })
  })

  admin.post('/pro/cancel', (_req, res) => {
    license.cancelCheckout()
    res.json({ ok: true })
  })

  // l'invitation (limite du jour, fin d'essai) a été vue, fenêtre visible
  admin.post('/pro/seen', jsonSmall, (req, res) => {
    const where = (req.body as { where?: unknown } | undefined)?.where
    if (where === 'limit' || where === 'trial' || where === 'welcome') license.promptSeen(where)
    res.json({ ok: true })
  })

  admin.post('/pro/close', (_req, res) => {
    license.closeCard()
    hub.broadcast('pro-changed', {})
    res.json({ ok: true })
  })

  admin.post('/pro/restore/start', jsonSmall, async (req, res) => {
    const r = await license.restoreStart((req.body as { email?: unknown } | undefined)?.email).catch(() => ({ error: 'error' as const }))
    res.json(r)
  })

  admin.post('/pro/restore/verify', jsonSmall, async (req, res) => {
    const r = await license.restoreVerify((req.body as { code?: unknown } | undefined)?.code).catch(() => ({ error: 'error' as const }))
    res.json(r)
  })

  admin.post('/pro/restore/reset', (_req, res) => {
    license.restoreReset()
    res.json({ ok: true })
  })

  // « Nous écrire » (achat utilisé sur trop d'ordinateurs) : la messagerie
  // du système, adresse fixe construite ici
  admin.post('/pro/contact', (_req, res) => {
    license.contactSupport()
    res.json({ ok: true })
  })

  // « Donner mon avis » : la messagerie, à la même adresse
  admin.post('/feedback', (_req, res) => {
    try {
      openExternal(FEEDBACK_MAILTO)
    } catch {
      // pas de messagerie : l'adresse est écrite à côté du bouton
    }
    res.json({ ok: true })
  })

  app.use('/api/admin', admin)

  // ---------- erreurs ----------

  app.use((_req, res) => res.status(404).json({ code: 'notFound' }))
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    // erreur inattendue du serveur (pas un corps refusé, déjà 4xx) : rapport
    // d'erreur nettoyé, si la personne a accepté les statistiques détaillées
    if (!err.status || err.status >= 500) telemetry.exception(err, 'server', true)
    if (res.headersSent) return res.destroy()
    res.status(err.status ?? 500).json({ code: 'internal' })
  })

  // ---------- HTTP + WebSocket ----------

  const server = http.createServer(app)
  server.maxRequestsPerSocket = 0
  // Connexions gardées ouvertes plus longtemps que les relances du téléphone
  // (toutes les 5 à 6 s) : Safari ne renvoie pas de lui-même un POST parti sur
  // une connexion que le PC venait juste de fermer (morceau de 8 Mo perdu).
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000
  // Un morceau de 8 Mo sur un wifi très lent dépassait les 5 min par défaut
  // de Node : refusé puis renvoyé depuis le début, sans fin (4 morceaux à la
  // fois sous 110 Ko/s). La page envoie maintenant moins de morceaux à la fois
  // quand le lien lâche, et le corps a 10 min, pour les anciennes pages aussi
  // (les en-têtes restent bornés à 66 s ci-dessus).
  server.requestTimeout = 10 * 60_000
  // au plus 48 connexions ouvertes par adresse : un téléphone en utilise une
  // dizaine (envois en parallèle, suivi) ; sans plafond, quelqu'un sur le wifi
  // gardait des centaines de requêtes lentes ouvertes, chacune avec sa mémoire.
  // La boucle locale (la page du PC) n'est pas limitée.
  const perIp = new Map<string, number>()
  server.on('connection', (socket) => {
    const ip = socket.remoteAddress ?? ''
    if (isLoopback(ip)) return
    const n = (perIp.get(ip) ?? 0) + 1
    if (n > MAX_CONNECTIONS_PER_IP) {
      socket.destroy()
      return
    }
    perIp.set(ip, n)
    socket.once('close', () => {
      const left = (perIp.get(ip) ?? 1) - 1
      if (left <= 0) perIp.delete(ip)
      else perIp.set(ip, left)
    })
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    let ok = false
    try {
      const url = new URL(req.url ?? '/', 'http://local')
      const cookieTok = parseCookies(req.headers.cookie)[ADMIN_COOKIE] ?? ''
      const qTok = url.searchParams.get('k') ?? ''
      ok =
        isLoopback((socket as import('node:net').Socket).remoteAddress) &&
        sameSiteOk(req.headers) &&
        url.pathname === '/ws/ui' &&
        [qTok, cookieTok].some((t) => t.length > 0 && timingSafeEqualStr(t, cfg.adminToken))
    } catch {
      ok = false
    }
    if (!ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => hub.add(ws))
  })

  // Écoute sur le port voulu, mais si un autre logiciel l'occupe déjà, on bascule
  // sur un autre port plutôt que de planter : d'abord quelques ports fixes
  // voisins de 47777, puis un port libre choisi par le système. Le port
  // obtenu est mémorisé (config.json) et repris aux lancements suivants :
  // l'icône posée sur l'écran d'accueil du téléphone garde la bonne adresse.
  const listenOn = (port: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '0.0.0.0')
    })

  // Le port de toujours d'abord, et on l'attend : relancé juste après avoir
  // été quitté, l'ancien Flitdrop le tient encore un instant. Basculer tout
  // de suite (et mémoriser l'autre port) cassait l'appairage des téléphones
  // et leur icône d'écran d'accueil, qui visent l'adresse et le port d'avant.
  // transferts interrompus relus avant la première requête (5 s au plus : un
  // disque externe endormi ne retarde pas l'ouverture de la fenêtre)
  await Promise.race([transfers.ready, new Promise<void>((r) => setTimeout(r, 5000).unref?.())])

  const candidates = portCandidates(wantedPort)
  const waitWanted = opts.port === undefined ? PORT_WAIT_MS : 0
  const firstTry = Date.now()
  let portWasBusy = false
  for (let i = 0; ; ) {
    const port = candidates[i] ?? 0
    try {
      await listenOn(port)
      break
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (port === 0 || (code !== 'EADDRINUSE' && code !== 'EACCES')) throw e
      portWasBusy = true
      if (i === 0 && code === 'EADDRINUSE' && Date.now() - firstTry < waitWanted) {
        await new Promise((r) => setTimeout(r, 400))
        continue
      }
      if (i === 0 && !opts.quiet) console.warn(`Port ${port} occupé, bascule sur un autre port pour ce lancement.`)
      i++
    }
  }
  actualPort = (server.address() as AddressInfo).port
  // compté sans rien d'identifiant : savoir si des PC changent de port (les
  // téléphones ne le retrouvent alors plus) aide à régler ce cas
  if (portWasBusy && opts.port === undefined) telemetry.track('port_busy', { fallback: actualPort !== wantedPort })
  // un port de secours ne sert que pour ce lancement : la config garde le
  // port habituel, retenté au prochain démarrage

  const adminUrl = `http://127.0.0.1:${actualPort}/app/?k=${encodeURIComponent(cfg.adminToken)}`
  // Flitdrop Pro : identité de la machine lue (une commande du système, d'ordinaire
  // quelques dizaines de ms ; 3 s au plus, jamais d'erreur), puis
  // configuration et achats en arrière-plan, sans rien attendre
  if (license.active) {
    let readyTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([license.ready, new Promise<void>((resolve) => (readyTimer = setTimeout(resolve, 3000)))])
    clearTimeout(readyTimer)
    license.start()
  }
  sweepDevices()
  syncDiscovery()
  greetAll()
  // premier lancement / mise à jour / actif du jour (no-op hors app de bureau)
  telemetry.start()

  /** Fichiers et dossiers du PC (clic droit, glisser sur l'icône). `to` :
   *  appareil choisi dans le menu ; sinon le dernier choisi. Un dossier part
   *  en un seul .zip. Rend le nombre d'éléments partis. */
  const addLocalFiles = async (paths: string[], wanted?: string): Promise<number> => {
    // appareil retiré entre-temps : rien ne part, surtout pas vers un autre
    const to = routeTo(wanted)
    if (!to) return 0
    let added = 0
    for (const p of paths) {
      // limite du jour (gratuit) : le reste n'est pas ajouté, la fenêtre le dit
      if (license.dailyLeft() <= 0) {
        license.noteRefused()
        break
      }
      let made = ''
      try {
        const st = await fs.promises.stat(p)
        if (!st.isFile() && !st.isDirectory()) continue
        if (st.isFile() && st.size > cfg.maxFileMB * 1024 * 1024) continue
        const base = sanitizeFilename(path.basename(path.resolve(p)))
        const copy = async (): Promise<{ file: string; name: string; size: number }> => {
          const name = st.isDirectory() ? `${base}.zip` : base
          const reserved = reserveUniquePath(outbox.dir, name)
          fs.closeSync(reserved.fd)
          made = reserved.path
          const size = st.isDirectory() ? await zipFolder(p, reserved.path) : (await fs.promises.copyFile(p, reserved.path), st.size)
          return { file: reserved.path, name, size }
        }
        for (const id of to.computers) {
          // un fichier part directement du disque, sans copie
          if (st.isFile()) queueFileTo(id, path.resolve(p), base, st.size, false)
          else {
            const z = await copy()
            queueFileTo(id, z.file, z.name, z.size, true, true)
          }
        }
        if (to.toPhones) {
          const c = await copy()
          outbox.addFile(path.basename(c.file), c.file, c.size, undefined, to.phones)
          hub.broadcast('outbox-changed', {})
        }
        license.countFiles(1)
        added++
      } catch {
        // illisible, dossier vide ou disque plein : on passe au suivant
        if (made) fs.unlink(made, () => {})
      }
    }
    return added
  }

  const addClipboardImage = (png: Buffer, thumb: string, w: number, h: number, fp?: string): void => {
    const computers = clipComputers().filter((id) => takesImages.has(id))
    if ((!cfg.clipHistoryEnabled && computers.length === 0) || !png || png.length === 0) return
    const hash = imageHash(png)
    const echo = !!remoteImage && remoteImage.w === w && remoteImage.h === h && Date.now() < remoteImage.until
    remoteImage = null
    if (hash === lastImageHash || echo) {
      lastImageHash = hash
      // image qu'on vient de recopier soi-même : l'entrée remontée en tête
      // retient son empreinte de presse-papiers
      if (typeof fp === 'string') clipHistory.adoptFingerprint(fp)
      return
    }
    lastImageHash = hash
    if (computers.length > 0 && png.length <= MAX_CLIP_IMAGE && !concealed()) {
      const body = { png: png.toString('base64'), thumb: thumb.length < 400_000 ? thumb : '', w, h }
      for (const id of computers) {
        const d = devices.get(id)
        if (d?.link) void clientFor(d).client.sendImage(body).catch(() => {})
      }
      telemetry.use('clip_synced')
    }
    if (!cfg.clipHistoryEnabled) return
    const entry = clipHistory.addImage(png, thumb, w, h, 'pc', cfg, typeof fp === 'string' && fp.length > 0 ? fp.slice(0, 200) : undefined)
    if (entry) hub.broadcast('cliphistory-changed', {})
  }

  return {
    port: actualPort,
    adminToken: cfg.adminToken,
    cfg,
    home,
    adminUrl,
    addLocalFiles,
    sendTargets: () => activeDevices().map((d) => ({ id: d.id, name: d.name, computer: d.computer, kind: d.computer ? 'computer' : d.platform === 'ipad' ? 'tablet' : 'phone' })),
    addClipboardImage,
    pollClipboard,
    telemetry,
    activity,
    setHost,
    setAutostart,
    license,
    close: async () => {
      telemetry.stop()
      license.stop()
      await clipHistory.flush()
      activity.close()
      clearInterval(clipTimer)
      clearInterval(clipPurgeTimer)
      clearInterval(pendingTimer)
      clearInterval(peerTimer)
      peerStop.abort()
      if (waitTimer) clearTimeout(waitTimer)
      discovery.stop()
      await transfers.closeAll()
      wss.close()
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      // connexions gardées ouvertes (65 s) mais inactives : fermées tout de suite
      server.closeIdleConnections?.()
      // un morceau encore en route sur un lien lent ne retient pas la fermeture :
      // il sera redemandé
      const cut = setTimeout(() => server.closeAllConnections?.(), 400)
      await closed
      clearTimeout(cut)
      stopSealPool()
    },
  }
}
