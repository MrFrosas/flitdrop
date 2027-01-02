// Auto-update façon VS Code / Slack : vérifie la derniere version publiee sur
// GitHub, la telecharge en arriere-plan et l'installe d'elle-meme, sans
// question : fenetre fermee, ordinateur au repos, aucun transfert en cours
// (update-moment.js). Flitdrop revient comme il etait, cache ou ouvert. Le flux tag -> release GitHub sert de serveur de mise a jour.
// Ce fichier est bundle par esbuild (electron-updater inline, electron externe)
// en updater.cjs pour eviter tout souci d'empaquetage node_modules du monorepo.
const { autoUpdater } = require('electron-updater')
const { mayInstall } = require('./update-moment.js')

/**
 * @param {{
 *  app: import('electron').App,
 *  Notification: typeof import('electron').Notification,
 *  tr: (key: string, params?: Record<string, string|number>) => string,
 *  isEnabled: () => boolean,
 *  getWin: () => import('electron').BrowserWindow | null,
 *  isBusy: () => boolean,
 *  idle: () => number,
 *  beforeInstall: (wasHidden: boolean) => void,
 *  onAppImageRenamed?: (newPath: string) => void,
 * }} opts
 */
function setupAutoUpdate(opts) {
  const { app, Notification, tr, isEnabled, getWin, isBusy, idle, beforeInstall, onAppImageRenamed } = opts
  // pas de mise a jour en developpement (app non empaquetee)
  if (!app.isPackaged) return { checkNow: () => {} }
  // macOS : l'app n'est pas notarisee, electron-updater n'y installerait rien
  // (Apple refuse une mise a jour non signee) et interrogerait GitHub pour
  // rien toutes les 6 h. main.cjs n'appelle pas ce module sur Mac : il lit
  // lui-meme la derniere version et montre la carte « Nouvelle version
  // disponible » (packages/core/src/host.ts). Garde-fou si on l'appelait quand
  // meme : rien ne tourne. A retirer le jour ou l'app Mac sera notarisee.
  if (process.platform === 'darwin') return { checkNow: () => {} }
  // Linux : seule l'AppImage se met a jour seule. Le .deb passerait par
  // pkexec/sudo dpkg (mot de passe administrateur inexplique, code de la
  // release lance en root) : il suit les mises a jour comme un paquet,
  // a la main ou par son gestionnaire.
  if (process.platform === 'linux' && !process.env.APPIMAGE) return { checkNow: () => {} }

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  // Windows et Linux (AppImage) ; macOS : voir plus haut.
  autoUpdater.on('error', () => {
    // silencieux : hors-ligne, pas de release, etc. ne doivent rien casser
  })
  // Linux : la nouvelle AppImage porte un autre nom et l'ancienne est effacee.
  // Emis pendant l'installation, avant la sortie : le lancement au demarrage
  // suit ici, meme quand la MAJ s'installe a la fermeture sans relance.
  autoUpdater.on('appimage-filename-updated', (newPath) => {
    try {
      if (onAppImageRenamed) onAppImageRenamed(newPath)
    } catch {
      // non critique
    }
  })

  let asked = false
  let ready = false
  let gone = false
  const visible = () => {
    const win = getWin()
    return !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized()
  }
  const attempt = () => {
    if (!ready || gone) return
    const win = getWin()
    if (!mayInstall({ enabled: isEnabled(), asked, busy: isBusy(), visible: visible(), focused: visible() && win.isFocused(), idle: idle() })) return
    gone = true
    beforeInstall(!visible())
    // silencieux, puis relance
    setImmediate(() => autoUpdater.quitAndInstall(true, true))
  }
  autoUpdater.on('update-downloaded', () => {
    if (ready) return
    ready = true
    attempt()
    setInterval(attempt, 20_000).unref?.()
  })
  // demandee a la main et rien de neuf : le dire
  autoUpdater.on('update-not-available', () => {
    if (!asked) return
    asked = false
    try {
      new Notification({ title: tr('update.upToDate'), body: tr('update.upToDateBody', { v: app.getVersion() }) }).show()
    } catch {
      // notifications non critiques
    }
  })

  const check = () => {
    autoUpdater.autoInstallOnAppQuit = isEnabled()
    if (isEnabled() && !ready) autoUpdater.checkForUpdates().catch(() => {})
  }
  // 1er controle 10 s apres le lancement (laisse l'app demarrer), puis toutes les 6 h
  setTimeout(check, 10_000)
  const timer = setInterval(check, 6 * 60 * 60 * 1000)
  timer.unref?.()

  return {
    checkNow: () => {
      asked = true
      if (ready) return attempt()
      autoUpdater.checkForUpdates().catch(() => {
        asked = false
      })
    },
  }
}

module.exports = { setupAutoUpdate }
