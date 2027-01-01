// Compile l'extension du Finder et la pose dans Flitdrop.app. Appelé par
// afterPack.cjs avant la signature. Demande les outils en ligne de commande
// de Xcode ; absents, l'app garde les actions rapides d'avant.
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

exports.buildFinderMenu = function (appPath, arch, version) {
  const ext = path.join(appPath, 'Contents', 'PlugIns', 'FlitdropFinder.appex')
  const bin = path.join(ext, 'Contents', 'MacOS', 'FlitdropFinder')
  fs.mkdirSync(path.dirname(bin), { recursive: true })
  execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos11.0`, '-application-extension', '-parse-as-library', '-module-name', 'FlitdropFinder',
    '-framework', 'Cocoa', '-framework', 'FinderSync', '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain', path.join(__dirname, 'FinderMenu.swift'), '-o', bin], { stdio: 'inherit' })
  fs.writeFileSync(path.join(ext, 'Contents', 'Info.plist'), fs.readFileSync(path.join(__dirname, 'Info.plist'), 'utf8').replaceAll('VERSION', version))
  return ext
}
/** Signature propre à l'extension : son bac à sable, après celle de l'app. */
exports.signFinderMenu = function (ext) {
  execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', '--entitlements', path.join(__dirname, 'entitlements.plist'), ext], { stdio: 'inherit' })
}
