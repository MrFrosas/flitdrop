// Cloudflare Pages Function : POST /api/license/play { purchase, device }
// Flitdrop Pro acheté dans l'app Android. Le téléphone confie le jeton d'achat Google
// à l'ordinateur relié (canal chiffré), et c'est l'ordinateur qui appelle ici : la
// licence est pour lui. Le même achat débloque jusqu'à 5 ordinateurs.
//   200 { token }                     achat vérifié chez Google, appareil inscrit, achat accusé
//   202 { pending: true }             paiement pas encore terminé chez Google
//   403 { error: "cancelled" }        achat annulé ou remboursé
//   403 { error: "unknown" }          Google ne connaît pas cet achat de Flitdrop Pro
//   403 { error: "test" }             achat de testeur (PLAY_ALLOW_TEST absent)
//   403 { error: "too_many_devices" } plus de 10 nouveaux ordinateurs en 30 jours
//   400 / 429 / 503                   requête invalide / trop de requêtes / Google ou base indisponibles
import { readLicenseEnv } from '../../_lib/license/config.js'
import { json, methodNotAllowed, badRequest, tooMany, disabled, unavailable, failClosed, readJsonBody, clientIp, isHex32, hitAll } from '../../_lib/license/http.js'
import { openDb, cleanupLater, bump, rememberCustomer, rememberPlayPurchase, registerDevice } from '../../_lib/license/db.js'
import { signToken, deviceHash, customerHash } from '../../_lib/license/crypto.js'
import { playPurchase, acknowledgePlay, playCustomerId, isPurchaseToken } from '../../_lib/license/play.js'

const READS_PER_MINUTE = 60 // lectures chez Google, tous isolats confondus

export async function onRequest({ request, env, waitUntil }) {
  if (request.method !== 'POST') return methodNotAllowed('POST')
  const cfg = readLicenseEnv(env, request)
  if (!cfg.enabled || !cfg.play) return disabled()

  const body = await readJsonBody(request)
  const purchase = body && body.purchase
  const device = body && body.device
  if (!isPurchaseToken(purchase) || !isHex32(device)) return badRequest()

  const wait = hitAll([
    [`play:ip:${clientIp(request)}`, 20, 60_000],
    [`play:dev:${device}`, 10, 60_000],
  ])
  if (wait) return tooMany(wait)

  try {
    const db = await openDb(cfg.db)
    cleanupLater(db, waitUntil)
    if (!(await bump(db, 'play:read', READS_PER_MINUTE, 60))) return unavailable()
    const bought = await playPurchase(cfg.play, purchase)
    if (bought.state === 'pending') return json({ pending: true }, 202)
    if (bought.state !== 'valid') return json({ error: bought.state }, 403)

    const customerId = await playCustomerId(purchase)
    // noté avant d'inscrire l'appareil : sans cette ligne, le renouvellement ne
    // retrouverait pas l'achat
    await rememberPlayPurchase(db, customerId, purchase)
    await rememberCustomer(db, await customerHash(customerId), customerId)
    const verdict = await registerDevice(db, { customerId, device: await deviceHash(device) })
    if (verdict !== 'ok') return json({ error: verdict }, 403)
    const token = await signToken(cfg, { device, customerId })
    // en dernier : si tout n'a pas marché, Google garde le droit de rembourser
    if (!bought.acknowledged) await acknowledgePlay(cfg.play, purchase)
    return json({ token })
  } catch (err) {
    return failClosed('play', err)
  }
}
