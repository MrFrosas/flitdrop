// Flitdrop Pro acheté dans l'app Android (Google Play Billing) : lecture de l'achat
// chez Google et accusé de réception. Google encaisse, gère la TVA et les
// remboursements : il est la source de vérité de ces achats, comme Paddle des siens.
//
// Même règle d'or que paddle.js : jamais de licence sur une erreur, jamais de retrait
// sans preuve. Toute réponse inattendue lève une PlayError (503 « retente plus tard »).
//
// Coupé par défaut : sans PLAY_SERVICE_ACCOUNT (clé JSON d'un compte de service Google,
// secret Cloudflare), aucune app n'est invitée à vendre (config.js, playEnabled).
//
// L'achat est accusé ICI, après vérification et au moment où un ordinateur est
// vraiment débloqué. Sans accusé sous 3 jours, Google rembourse tout seul : personne
// ne paie pour un Pro qui n'est jamais arrivé.
import { state } from './state.js'
import { nowMs, nowSec } from './http.js'
import { b64urlEncode, sha256Hex } from './crypto.js'

const TOKEN_URL = 'https://oauth2.googleapis.com/token' // jamais celle du fichier de clé
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const CALL_MS = 4000

export class PlayError extends Error {
  constructor(status, code) {
    super(`play ${status} ${code || ''}`.trim())
    this.name = 'PlayError'
    this.status = status
    this.code = code || ''
  }
}

// Jeton d'achat Google : opaque, borné, sans caractère qui changerait l'adresse appelée.
export const isPurchaseToken = (v) => typeof v === 'string' && v.length >= 20 && v.length <= 1500 && /^[A-Za-z0-9._-]+$/.test(v) && !/^\.+$/.test(v)

// Client interne d'un achat Google (même place que l'id client Paddle dans la base).
export const playCustomerId = async (purchase) => 'gpl_' + (await sha256Hex('flitdrop-play-v1:' + purchase)).slice(0, 32)
export const isPlayCustomer = (id) => typeof id === 'string' && /^gpl_[0-9a-f]{32}$/.test(id)

async function call(url, init) {
  let res
  try {
    res = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(CALL_MS) })
  } catch {
    throw new PlayError(0, 'network')
  }
  const text = await res.text().catch(() => '')
  let data = null
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = null
  }
  return { status: res.status, ok: res.ok, data }
}

async function accessToken(play) {
  const cached = state.playToken
  if (cached && cached.email === play.email && cached.until > nowMs()) return cached.token
  let jwt
  try {
    const key = await crypto.subtle.importKey('pkcs8', play.key, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
    const enc = new TextEncoder()
    const iat = nowSec()
    const body = [{ alg: 'RS256', typ: 'JWT' }, { iss: play.email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 }].map((o) => b64urlEncode(enc.encode(JSON.stringify(o)))).join('.')
    jwt = body + '.' + b64urlEncode(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(body)))
  } catch {
    throw new PlayError(0, 'service_key')
  }
  const r = await call(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
  })
  const token = r.data && r.data.access_token
  if (!r.ok || typeof token !== 'string' || !token) throw new PlayError(r.status, 'oauth')
  const ttl = Math.min(Math.max(Number(r.data.expires_in) || 0, 0), 3600)
  state.playToken = { email: play.email, token, until: nowMs() + Math.max(0, ttl - 120) * 1000 }
  return token
}

async function api(play, path, init = {}) {
  const r = await call(`${API}/${play.packageName}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${await accessToken(play)}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
  })
  if (r.status === 401) state.playToken = null
  return r
}

// État d'un achat : { state, acknowledged }
//   'valid'     payé, le bon produit, pas annulé ;
//   'pending'   paiement pas encore terminé (espèces, virement...) ;
//   'cancelled' annulé ou remboursé chez Google (preuve positive) ;
//   'test'      achat de testeur, refusé tant que PLAY_ALLOW_TEST ne vaut pas 1 ;
//   'unknown'   jeton inconnu de Google, ou autre produit : ni licence, ni retrait.
export async function playPurchase(play, purchase) {
  if (!isPurchaseToken(purchase)) throw new PlayError(0, 'bad_token')
  const r = await api(play, `/purchases/productsv2/tokens/${encodeURIComponent(purchase)}`)
  if (r.status === 400 || r.status === 404 || r.status === 410) return { state: 'unknown', acknowledged: false }
  if (!r.ok) throw new PlayError(r.status, 'get')
  const d = r.data
  const lines = d && Array.isArray(d.productLineItem) ? d.productLineItem : null
  const at = d && d.purchaseStateContext && d.purchaseStateContext.purchaseState
  if (!lines || typeof at !== 'string') throw new PlayError(200, 'bad_shape')
  const acknowledged = d.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'
  if (!lines.some((l) => l && l.productId === play.productId)) return { state: 'unknown', acknowledged }
  if (at === 'CANCELLED') return { state: 'cancelled', acknowledged }
  if (at === 'PENDING') return { state: 'pending', acknowledged }
  if (at !== 'PURCHASED') throw new PlayError(200, 'bad_state')
  if (d.testPurchaseContext && !play.allowTest) return { state: 'test', acknowledged }
  return { state: 'valid', acknowledged }
}

// « Bien reçu » : définitif. Deux demandes en même temps : Google peut refuser la
// seconde alors que la première a marché, on relit donc l'achat avant de conclure.
export async function acknowledgePlay(play, purchase) {
  const r = await api(play, `/purchases/products/${play.productId}/tokens/${encodeURIComponent(purchase)}:acknowledge`, { method: 'POST', body: '{}' })
  if (r.ok) return
  const again = await playPurchase(play, purchase)
  if (again.state !== 'valid' || !again.acknowledged) throw new PlayError(r.status, 'acknowledge')
}
