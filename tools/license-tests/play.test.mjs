// Flitdrop Pro acheté dans l'app Android : vérification chez Google, accusé, renouvellement.
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { resetLicenseState } from '../../functions/_lib/license/state.js'
import * as configRoute from '../../functions/api/license/config.js'
import * as playRoute from '../../functions/api/license/play.js'
import * as renewRoute from '../../functions/api/license/renew.js'
import * as readyRoute from '../../functions/api/license/ready.js'
import { T, setup, teardown, call, decodeToken, sandboxEnv, prodEnv, paddleCalls, hex32, DEV } from './harness.mjs'

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' })
const ACCOUNT = JSON.stringify({ type: 'service_account', client_email: 'flitdrop-pro@flitdrop-test.iam.gserviceaccount.com', private_key: PEM, token_uri: 'https://voleur.example/token' })
const BOUGHT = 'abcdefghijklmnop.AO-J1Oz_achat-de-test-0001'

const env = (patch = {}) => sandboxEnv({ PLAY_SERVICE_ACCOUNT: ACCOUNT, ...patch })
const buy = (patch = {}, token = BOUGHT) =>
  (T.world.play.purchases[token] = {
    productLineItem: [{ productId: 'flitdrop_pro', productOfferDetails: { quantity: 1, refundableQuantity: 1 } }],
    purchaseStateContext: { purchaseState: 'PURCHASED' },
    orderId: 'GPA.0000-0000-0000-00000',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    ...patch,
  })
const ask = (body = {}, o = {}) => call(playRoute, { purchase: BOUGHT, device: DEV, ...body }, { env: env(), ...o })
const google = () => T.world.calls.filter((c) => c.host.endsWith('googleapis.com'))

beforeEach(() => setup())
afterEach(() => teardown())

test('coupé par défaut, ou avec une clé mal formée : rien à vendre, aucun appel à Google', async () => {
  buy()
  assert.equal((await call(configRoute, null, { method: 'GET' })).body.playEnabled, false)
  assert.equal((await ask({}, { env: sandboxEnv() })).status, 503)
  for (const bad of ['{', '{}', JSON.stringify({ client_email: 'x@y.z', private_key: PEM }), JSON.stringify({ client_email: 'a@b.iam.gserviceaccount.com', private_key: 'rien' })]) {
    assert.equal((await call(configRoute, null, { method: 'GET', env: env({ PLAY_SERVICE_ACCOUNT: bad }) })).body.playEnabled, false)
  }
  assert.equal((await call(configRoute, null, { method: 'GET', env: env({ LICENSE_ENABLED: '' }) })).body.playEnabled, false)
  const on = await call(configRoute, null, { method: 'GET', env: env() })
  assert.equal(on.body.playEnabled, true)
  assert.ok(!on.text.includes('PRIVATE') && !on.text.includes('gserviceaccount'))
  assert.equal(google().length, 0)
})

test('achat payé : jeton signé pour cet ordinateur, accusé une seule fois, jamais Paddle', async () => {
  buy()
  const r = await ask()
  assert.equal(r.status, 200)
  const { valid, payload } = decodeToken(r.body.token)
  assert.ok(valid)
  assert.equal(payload.dev, DEV)
  assert.equal(payload.plan, 'pro')
  assert.deepEqual(T.world.play.acks, [BOUGHT])
  assert.equal((await ask({ device: hex32('autre') })).status, 200, 'un deuxième ordinateur')
  assert.equal(T.world.play.acks.length, 1)
  assert.equal(T.world.play.tokens, 1, 'accès Google réutilisé')
  assert.equal(paddleCalls().length, 0)
  assert.ok(google().every((c) => ['oauth2.googleapis.com', 'androidpublisher.googleapis.com'].includes(c.host)), 'token_uri du fichier ignoré')
})

test('en attente, annulé, inconnu, autre produit : jamais de jeton, jamais d’accusé', async () => {
  buy({ purchaseStateContext: { purchaseState: 'PENDING' } })
  assert.equal((await ask()).status, 202)
  buy({ purchaseStateContext: { purchaseState: 'CANCELLED' } })
  assert.deepEqual((await ask()).body, { error: 'cancelled' })
  buy({ productLineItem: [{ productId: 'autre' }] })
  assert.deepEqual((await ask()).body, { error: 'unknown' })
  assert.deepEqual((await ask({ purchase: 'jeton-jamais-vu-chez-google' })).body, { error: 'unknown' })
  assert.equal(T.world.play.acks.length, 0)
})

test('achat de testeur : refusé, sauf PLAY_ALLOW_TEST = 1', async () => {
  buy({ testPurchaseContext: { fopType: 'TEST' } })
  assert.deepEqual((await ask()).body, { error: 'test' })
  assert.equal((await ask({}, { env: prodEnv({ PLAY_SERVICE_ACCOUNT: ACCOUNT }) })).status, 403)
  assert.equal((await ask({}, { env: env({ PLAY_ALLOW_TEST: '1' }) })).status, 200)
})

test('Google en panne, accusé refusé ou réponse étrange : 503, jamais de jeton ; puis ça remarche', async () => {
  buy()
  for (const status of [401, 403, 429, 500]) {
    T.world.play.fail = status
    const r = await ask()
    assert.equal(r.status, 503)
    assert.equal(r.body.token, undefined)
  }
  T.world.play.fail = null
  T.world.play.ackFail = true
  assert.equal((await ask()).status, 503, 'pas accusé : Google remboursera, donc pas de Pro')
  T.world.play.ackFail = false
  resetLicenseState()
  T.world.play.oauth = 400
  assert.equal((await ask()).status, 503)
  T.world.play.oauth = 200
  buy({ purchaseStateContext: {} })
  assert.equal((await ask()).status, 503)
  buy()
  assert.equal((await ask()).status, 200)
  assert.ok(!T.logs.join('\n').includes(BOUGHT), 'le jeton d’achat ne va jamais au journal')
})

test('entrées invalides : 400, sans appel', async () => {
  for (const purchase of [undefined, 5, '', 'court', 'a'.repeat(1501), '../../products/x/tokens/yyyyyyyy', 'avec espace dans le jeton']) assert.equal((await ask({ purchase })).status, 400)
  assert.equal((await ask({ device: 'X' })).status, 400)
  assert.equal((await call(playRoute, null, { method: 'GET', env: env() })).status, 405)
  assert.equal(google().length, 0)
})

test('renouvellement : relu chez Google ; remboursé -> retiré ; clé absente, panne ou doute -> gardé', async () => {
  buy()
  const { token } = (await ask()).body
  const renew = (e = env()) => call(renewRoute, { token, device: DEV }, { env: e })
  const ok = await renew()
  assert.equal(ok.status, 200)
  assert.ok(decodeToken(ok.body.token).valid)
  assert.equal((await renew(sandboxEnv())).status, 503)
  T.world.play.fail = 500
  assert.equal((await renew()).status, 503)
  T.world.play.fail = null
  delete T.world.play.purchases[BOUGHT]
  assert.equal((await renew()).status, 503)
  buy({ purchaseStateContext: { purchaseState: 'CANCELLED' } })
  const gone = await renew()
  assert.equal(gone.status, 403)
  assert.deepEqual(gone.body, { error: 'revoked' })
  assert.equal(paddleCalls().length, 0)
})

test('ready : dit si Google accepte la clé, sans la montrer', async () => {
  const sale = async (e) => (resetLicenseState(), (await call(readyRoute, null, { method: 'GET', env: e })).body.androidSale)
  assert.equal(await sale(sandboxEnv()), 'off')
  assert.equal(await sale(env({ PLAY_SERVICE_ACCOUNT: '{}' })), 'invalid')
  assert.equal(await sale(env()), 'ok')
  T.world.play.fail = 403
  assert.equal(await sale(env()), 'denied')
})
