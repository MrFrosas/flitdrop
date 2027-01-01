// Vecteurs de test de la crypto, produits par le code de l'ordinateur.
//   cd packages/core && npx tsx ../../apps/android/outils/vecteurs.mts
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../packages/core/src')
const { seal, sealJSON, _setAeadEngine } = await import(src + '/crypto.ts')
const { codePairKey, CODEPAIR_AAD } = await import(src + '/codepair.ts')
const { instanceTag } = await import(src + '/discovery.ts')
const b = (u: Uint8Array) => Buffer.from(u).toString('base64url')
const aead = []
for (const engine of ['noble', 'native'] as const) {
  _setAeadEngine(engine)
  for (const n of [0, 1, 15, 16, 17, 63, 64, 65, 1000, 70_001]) {
    const key = crypto.randomBytes(32)
    const plain = crypto.randomBytes(n)
    const aad = `wd1|appareil_${n}|chunk|transfert|${n}`
    aead.push({ engine, key: b(key), aad, plain: b(plain), sealed: b(seal(key, plain, aad)) })
  }
}
const jkey = crypto.randomBytes(32)
const json = { key: b(jkey), aad: 'wd1|abc|hello:res', obj: { desktopName: 'PC de Zoé « 1 »', n: 42 }, p: '' }
json.p = sealJSON(jkey, json.obj, json.aad)
// liaison par code : le téléphone garde `phonePriv`, l'ordinateur répond `pcPub` et `p`
const phone = crypto.generateKeyPairSync('x25519')
const pc = crypto.generateKeyPairSync('x25519')
const pj = phone.privateKey.export({ format: 'jwk' })
const pcPub = String(pc.publicKey.export({ format: 'jwk' }).x)
const shared = new Uint8Array(crypto.diffieHellman({ privateKey: pc.privateKey, publicKey: phone.publicKey }))
const code = '482913'
const k = codePairKey(shared, code, String(pj.x), pcPub)
const link = { id: 'appareil12', keyB64: b(crypto.randomBytes(32)), instanceId: 'instance-essai' }
const pair = { phonePriv: pj.d, phonePub: pj.x, pcPub, code, key: b(k), p: sealJSON(k, link, CODEPAIR_AAD), link }
const out = { aead, json, pair, tag: { instanceId: 'instance-essai', tag: instanceTag('instance-essai') } }
fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../app/src/test/resources/vecteurs.json'), JSON.stringify(out, null, 1))
console.log(aead.length, 'vecteurs')
process.exit(0)
