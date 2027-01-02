// Signature Developer ID et validation par Apple (notarisation) de Flitdrop.app.
//
//   node notarize-mac.mjs arm64            l'app de release/mac-arm64
//   node notarize-mac.mjs x64 <chemin.app>  une autre app, remplacée sur place
//
// Aucun mot de passe ni clé : Xcode signe et envoie avec le compte déjà ouvert
// dans Xcode > Réglages > Comptes (certificat géré par Apple). L'app est rangée
// dans une archive Xcode, exportée en « developer-id », envoyée, puis reprise
// avec le ticket d'Apple agrafé : elle s'ouvre ensuite sans avertissement, même
// sans connexion. À lancer après electron-builder et avant make-dmg.mjs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const TEAM = 'K2235Q8LU4'
const arch = process.argv[2] || 'arm64'
if (!['arm64', 'x64'].includes(arch)) throw new Error(`architecture inconnue : ${arch}`)
const app = path.resolve(process.argv[3] || path.join(here, 'release', arch === 'arm64' ? 'mac-arm64' : 'mac', 'Flitdrop.app'))
if (!fs.existsSync(app)) throw new Error(`introuvable : ${app}`)

const work = fs.mkdtempSync(path.join(os.tmpdir(), `flitdrop-apple-${arch}-`))
const archive = path.join(work, 'Flitdrop.xcarchive')
const inside = path.join(archive, 'Products', 'Applications', 'Flitdrop.app')
const say = (m) => console.log(`  • ${m}`)

// 1. signature de départ, du plus profond vers l'app : Xcode reprend les droits
//    posés ici et remplace la signature par celle de Developer ID
const identity = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }).match(/([0-9A-F]{40}) "Apple Development/)?.[1]
if (!identity) throw new Error('aucun certificat « Apple Development » : ouvrir Xcode > Réglages > Comptes')
const sign = (target, entitlements) =>
  execFileSync('codesign', ['--force', '--options', 'runtime', '--timestamp=none', '--sign', identity, ...(entitlements ? ['--entitlements', entitlements] : []), target], { stdio: ['ignore', 'ignore', 'pipe'] })
const list = (dir, keep) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(keep).map((n) => path.join(dir, n)) : [])

fs.mkdirSync(path.dirname(inside), { recursive: true })
execFileSync('ditto', [app, inside])
const frameworks = path.join(inside, 'Contents', 'Frameworks')
const electron = path.join(frameworks, 'Electron Framework.framework', 'Versions', 'A')
const rights = path.join(here, 'build', 'entitlements.mac.plist')
for (const f of [
  ...list(path.join(electron, 'Libraries'), (n) => n.endsWith('.dylib')),
  ...list(path.join(electron, 'Helpers'), () => true),
  ...list(path.join(frameworks, 'Squirrel.framework', 'Versions', 'A', 'Resources'), (n) => n === 'ShipIt'),
  ...list(frameworks, (n) => n.endsWith('.framework')),
]) sign(f)
for (const f of list(frameworks, (n) => n.endsWith('.app'))) sign(f, rights)
for (const f of list(path.join(inside, 'Contents', 'PlugIns'), (n) => n.endsWith('.appex'))) sign(f, path.join(here, 'mac-menu', 'entitlements.plist'))
sign(inside, rights)
execFileSync('codesign', ['--verify', '--deep', '--strict', inside], { stdio: 'inherit' })

// 2. archive Xcode autour de l'app
const plist = (body) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>${body}</dict></plist>\n`
const str = (k, v) => `<key>${k}</key><string>${v}</string>`
const info = (k) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Print ${k}`, path.join(inside, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim()
fs.writeFileSync(
  path.join(archive, 'Info.plist'),
  plist(
    `<key>ApplicationProperties</key><dict>${str('ApplicationPath', 'Applications/Flitdrop.app')}<key>Architectures</key><array><string>${arch === 'x64' ? 'x86_64' : 'arm64'}</string></array>` +
      ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleVersion'].map((k) => str(k, info(k))).join('') +
      `${str('SigningIdentity', 'Apple Development')}${str('Team', TEAM)}</dict><key>ArchiveVersion</key><integer>2</integer><key>CreationDate</key><date>${new Date().toISOString().slice(0, 19)}Z</date>${str('Name', 'Flitdrop')}${str('SchemeName', 'Flitdrop')}`
  )
)
const options = path.join(work, 'envoi.plist')
fs.writeFileSync(options, plist(str('method', 'developer-id') + str('destination', 'upload') + str('signingStyle', 'automatic') + str('teamID', TEAM)))

// 3. envoi, puis attente de la réponse d'Apple (quelques minutes d'ordinaire)
say(`${arch} : envoi à Apple`)
const sent = spawnSync('xcodebuild', ['-exportArchive', '-archivePath', archive, '-exportPath', path.join(work, 'envoi'), '-exportOptionsPlist', options, '-allowProvisioningUpdates'], { encoding: 'utf8', maxBuffer: 1 << 28 })
if (sent.status !== 0) throw new Error(`envoi refusé :\n${(sent.stdout + sent.stderr).slice(-3000)}`)
say(`${arch} : reçu par Apple, vérification en cours`)
const out = path.join(work, 'valide')
const limit = Date.now() + 2 * 3600_000
for (;;) {
  fs.rmSync(out, { recursive: true, force: true })
  const got = spawnSync('xcodebuild', ['-exportNotarizedApp', '-archivePath', archive, '-exportPath', out], { encoding: 'utf8', maxBuffer: 1 << 28 })
  if (got.status === 0) break
  const text = got.stdout + got.stderr
  if (/invalid|rejected/i.test(text) || Date.now() > limit) throw new Error(`app non validée par Apple :\n${text.slice(-3000)}`)
  await new Promise((r) => setTimeout(r, 20_000))
}

// 4. contrôles de macOS lui-même, puis l'app validée remplace celle de départ
const ready = path.join(out, 'Flitdrop.app')
execFileSync('codesign', ['--verify', '--deep', '--strict', ready], { stdio: 'inherit' })
execFileSync('xcrun', ['stapler', 'validate', '-q', ready], { stdio: 'inherit' })
execFileSync('spctl', ['--assess', '--type', 'execute', ready], { stdio: 'inherit' })
fs.rmSync(app, { recursive: true, force: true })
execFileSync('ditto', [ready, app])
fs.rmSync(work, { recursive: true, force: true })
say(`${arch} : validée par Apple, ticket agrafé`)
