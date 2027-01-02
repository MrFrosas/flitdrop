const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  Notification,
  clipboard,
  nativeImage,
  nativeTheme,
  shell,
  dialog,
  powerMonitor,
  powerSaveBlocker,
  ipcMain,
} = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const { execFile } = require('node:child_process')

let win = null
// un aperçu Apple a déjà été ouvert : le suivant attend sa fermeture
let previewed = false
let tray = null
let core = null
let updater = null
let quitting = false
let clipWatcher = null
// fonctions du coeur pour le système (host.ts), chargées au démarrage
let host = null
let keepAwake = null
let macUpdates = null
let macUpdate = null
// macOS, lancement à l'ouverture de session : icône du Dock cachée jusqu'à
// la première ouverture de la fenêtre
let dockHidden = false
const isMacOS = process.platform === 'darwin'
// Windows n'affiche les notifications que sous l'identité du raccourci posé
// par l'installeur (appId d'electron-builder.yml)
if (process.platform === 'win32') app.setAppUserModelId('app.flitdrop.desktop')
// Raccourci posé par une vieille version : il porte une autre identité, et la
// barre des tâches ne lui relie ni l'icône ni les notifications. Réparé.
function repairShortcut() {
  if (process.platform !== 'win32' || !app.isPackaged) return
  const file = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Flitdrop.lnk')
  try {
    if (!fs.existsSync(file)) return
    const link = shell.readShortcutLink(file)
    if (link.target.toLowerCase() !== process.execPath.toLowerCase() || link.appUserModelId === 'app.flitdrop.desktop') return
    shell.writeShortcutLink(file, 'update', { ...link, appUserModelId: 'app.flitdrop.desktop' })
  } catch {
    // raccourci illisible : laissé tel quel
  }
}

// i18n : fonctions du bundle coeur, chargées au démarrage. `tr` traduit selon le
// réglage de langue du PC, sinon la locale du système d'exploitation.
let _t = null
let _resolveLang = null
let _langFrom = null
const tr = (key, params) =>
  _t ? _t(_resolveLang(core && core.cfg ? core.cfg.lang : 'auto', _langFrom(app.getLocale())), key, params) : key

// Canal d'installation, pour les statistiques : Microsoft Store, installeur
// Windows (nsis), .dmg, AppImage, .deb, ou lancement de développement. La
// fiche du Store sert le même installeur .exe que le site : c'est l'installeur
// qui pose le marqueur « store-install » à côté de l'exe (build/installer.nsh),
// et le coeur garde « store » dans la config après une mise à jour.
function installChannel() {
  if (!app.isPackaged) return 'dev'
  if (process.platform === 'win32') {
    if (process.windowsStore) return 'store'
    try {
      if (fs.existsSync(path.join(path.dirname(process.execPath), 'store-install'))) return 'store'
    } catch {
      // illisible : installeur classique
    }
    return 'nsis'
  }
  if (process.platform === 'darwin') return 'dmg'
  if (process.env.APPIMAGE) return 'appimage'
  return 'deb'
}

// Rapports d'erreur du processus principal : confiés au coeur, qui les nettoie
// et ne les envoie qu'avec l'accord « statistiques détaillées ». Le moniteur
// n'altère pas le comportement par défaut d'Electron en cas d'exception.
function reportMainError(err, handled) {
  try {
    if (core && core.telemetry) core.telemetry.exception(err, 'main', handled)
  } catch {
    // jamais d'erreur en rapportant une erreur
  }
}
process.on('uncaughtExceptionMonitor', (err) => reportMainError(err, false))
process.on('unhandledRejection', (reason) => {
  console.error('Promesse rejetée non gérée :', reason)
  reportMainError(reason, false)
})

// Surveillance UNIQUE du presse-papiers : une minuterie pour le texte (lu par
// Electron et confié au coeur, sans lancer pbpaste ni PowerShell) et pour les
// images (ce que la page web ne peut pas lire). Une image restée copiée n'est
// plus réencodée ni relue en entier sans signe de nouvelle copie.
// Ralentie après une minute sans activité ou quand tout est coupé, en pause
// écran verrouillé ou en veille, avec une vérification immédiate au retour.
function watchClipboard(ClipboardWatcher) {
  clipWatcher = new ClipboardWatcher({
    clipboard,
    checkText: () => (core ? core.pollClipboard() : undefined),
    // Linux sous Wayland : le texte passe encore par wl-paste, qu'on ne lance
    // pas quand le presse-papiers ne contient qu'une image
    textNeedsTextFormat: usesExternalTextRead(),
    imagesEnabled: () => !!core && core.cfg.clipHistoryEnabled,
    anyEnabled: () => !!core && (core.cfg.clipHistoryEnabled || core.cfg.clipboardAutoPush),
    onImage: (png, thumb, w, h, fp) => {
      if (core) core.addClipboardImage(png, thumb, w, h, fp)
    },
    // miniature JPEG : une image transparente est d'abord posée sur du blanc
    fromBitmap: (bitmap, size) => nativeImage.createFromBitmap(bitmap, size),
    idleSeconds: () => powerMonitor.getSystemIdleTime(),
  })
  clipWatcher.start()
  // verrouillage : macOS et Windows seulement ; la veille partout. Deux causes
  // distinctes : un réveil derrière l'écran verrouillé reste en pause.
  powerMonitor.on('lock-screen', () => clipWatcher && clipWatcher.lock())
  powerMonitor.on('unlock-screen', () => clipWatcher && clipWatcher.unlock())
  powerMonitor.on('suspend', () => clipWatcher && clipWatcher.suspend())
  powerMonitor.on('resume', () => clipWatcher && clipWatcher.wake())
}

// Langue et région du système (« fr-FR ») : la devise des prix de Flitdrop
// Pro. app.getLocale() ne donne souvent que la langue (« fr »).
function preferredLocale() {
  try {
    const list = typeof app.getPreferredSystemLanguages === 'function' ? app.getPreferredSystemLanguages() : []
    if (Array.isArray(list) && typeof list[0] === 'string' && list[0]) return list[0]
  } catch {
    // repli ci-dessous
  }
  try {
    if (typeof app.getSystemLocale === 'function') return app.getSystemLocale()
  } catch {
    // repli ci-dessous
  }
  return app.getLocale()
}

// Linux sous Wayland : on garde wl-paste tant que la lecture par Electron n'est
// pas testée sur Ubuntu.
function usesExternalTextRead() {
  return process.platform === 'linux' && !!process.env.WAYLAND_DISPLAY
}

// Transferts : le PC ne se met pas en veille tant que des octets passent
// (téléphone vers PC ou l'inverse), et la progression s'affiche sur l'icône de
// la barre des tâches (Windows) ou du Dock (macOS). Tout est rendu 30 s après
// le dernier octet, au plus tard 30 min sans nouvelle, et à la fermeture.
// Un coeur plus ancien sans core.activity : rien ne change.
/** Dernier signe d'un transfert : une mise à jour attend une minute de calme. */
let lastByte = 0
function watchTransfers() {
  if (!core || !core.activity || typeof core.activity.on !== 'function' || !host || !host.TransferKeepAwake) return
  try {
    keepAwake = new host.TransferKeepAwake({
      blocker: powerSaveBlocker,
      setProgress: (value) => {
        if (win && !win.isDestroyed()) win.setProgressBar(value)
      },
    })
    core.activity.on('transfer', (state) => {
      lastByte = Date.now()
      if (keepAwake) keepAwake.update(state)
    })
  } catch {
    keepAwake = null
  }
}

// Notification quand quelque chose arrive, sauf si la fenêtre est déjà devant.
// Un clic montre le fichier dans son dossier ; un texte ouvre la fenêtre.
// Gardées en mémoire tant qu'elles sont affichées (sinon le clic se perd).
const shownNotices = new Set()
let arrivals = null
function onCoreEvent(type, data) {
  if (!host || !host.ArrivalNotices) return
  if (type !== 'transfer-done' && type !== 'text-received') return
  arrivals = arrivals || new host.ArrivalNotices({ show: showArrival })
  arrivals.event(type, data)
}
function showArrival(a) {
  const last = a.files[a.files.length - 1]
  // réglage « Ouvrir le dossier » : comme AirDrop, le fichier se montre de
  // lui-même, une fois par lot. Pas de notification en plus.
  if (core && core.cfg.openOnReceive && last && fs.existsSync(last.path)) {
    if (!a.update) shell.showItemInFolder(last.path)
    return () => {}
  }
  if (!core || core.cfg.notifications === false || !Notification.isSupported()) return null
  if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) return null
  const n = a.files.length
  const note = new Notification({
    title: n === 0 ? tr(a.text && a.text.copied ? 'notif.textCopied' : 'notif.text') : n === 1 ? a.files[0].name : tr('notif.arrived', { n }),
    body: n === 0 ? tr('notif.from', { name: a.device }) : tr('notif.fromOpen', { name: a.device }),
    silent: a.update || core.cfg.sounds === false,
  })
  const done = () => shownNotices.delete(note)
  note.on('click', () => {
    done()
    if (core) core.telemetry.use('notif_click')
    if (last && fs.existsSync(last.path)) shell.showItemInFolder(last.path)
    else showWindow()
  })
  note.on('close', done)
  note.on('failed', done)
  shownNotices.add(note)
  if (shownNotices.size > 20) shownNotices.delete(shownNotices.values().next().value)
  note.show()
  return () => note.close()
}

// Windows : boutons réduire, agrandir et fermer, posés sur la page.
function titleBarLook() {
  return { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#eef3ff' : '#0d1b3e', height: 40 }
}
// Le thème choisi dans Flitdrop vaut aussi pour le cadre de la fenêtre, les
// menus et les boîtes de dialogue.
function followTheme() {
  const theme = core && core.cfg.theme
  nativeTheme.themeSource = theme === 'light' || theme === 'dark' ? theme : 'system'
}
nativeTheme.on('updated', () => {
  if (!win || win.isDestroyed()) return
  win.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#0a1022' : '#f6f9ff')
  if (process.platform === 'win32') win.setTitleBarOverlay(titleBarLook())
})

// Aperçu d'un fichier reçu (Windows, Linux) : une grande fenêtre à part, qui
// prend presque tout l'écran où se trouve Flitdrop. Une seule : un autre
// fichier la réutilise. Fermée, elle rend sa mémoire.
/** @type {import('electron').BrowserWindow | null} */
let viewer = null
function openViewer(page) {
  const { screen } = require('electron')
  const origin = `http://127.0.0.1:${core.port}`
  const osTag = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
  const url = `${origin}${page}&os=${osTag}`
  if (viewer && !viewer.isDestroyed()) {
    void viewer.loadURL(url)
    viewer.show()
    return
  }
  const area = screen.getDisplayMatching(win.getBounds()).workArea
  const width = Math.round(Math.min(area.width * 0.9, 2200))
  const height = Math.round(area.height * 0.92)
  viewer = new BrowserWindow({
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
    minWidth: 420,
    minHeight: 360,
    show: false,
    autoHideMenuBar: true,
    title: 'Flitdrop',
    icon: path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a1022' : '#f6f9ff',
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: { ...titleBarLook(), height: 52 } } : {}),
    // pas de preload : la page n'a besoin que du serveur local
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, plugins: true },
  })
  viewer.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  viewer.webContents.on('will-navigate', (e, to) => {
    if (!String(to).startsWith(origin + '/app/')) e.preventDefault()
  })
  viewer.once('ready-to-show', () => viewer && viewer.show())
  viewer.on('closed', () => {
    viewer = null
  })
  void viewer.loadURL(url)
}

// Panneau de l'icône de la barre (Mac, Windows) : les derniers fichiers reçus,
// leur dossier, l'application. Ouvert d'un clic, caché dès qu'on clique
// ailleurs, et fermé pour de bon après deux minutes (il rend sa mémoire).
const PANEL_SIZE = { width: 420, height: 620 }
// petit écran : jamais plus haut que la place libre
let PANEL = PANEL_SIZE
/** @type {import('electron').BrowserWindow | null} */
let panel = null
let panelHiddenAt = 0
let panelTimer = null
function placePanel() {
  const { screen } = require('electron')
  const icon = tray.getBounds()
  const near = icon.width > 0 ? { x: Math.round(icon.x + icon.width / 2), y: Math.round(icon.y + icon.height / 2) } : screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(near).workArea
  PANEL = { width: PANEL_SIZE.width, height: Math.min(PANEL_SIZE.height, area.height - 16) }
  const at = host.panelSpot(icon.width > 0 ? icon : { ...near, width: 1, height: 1 }, area, PANEL)
  panel.setBounds({ ...at, ...PANEL })
}
function togglePanel() {
  if (!core || !tray) return
  const open = panel && !panel.isDestroyed()
  // le clic qui ferme le panneau l'a déjà caché en lui prenant le premier plan
  if ((open && panel.isVisible()) || Date.now() - panelHiddenAt < 300) {
    if (open) panel.hide()
    return
  }
  clearTimeout(panelTimer)
  core.telemetry.use('panel_open')
  if (open) {
    placePanel()
    panel.show()
    return
  }
  const origin = `http://127.0.0.1:${core.port}`
  panel = new BrowserWindow({
    ...PANEL,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    title: 'Flitdrop',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0a1022' : '#f6f9ff',
    // pas de preload : la page n'a besoin que du serveur local
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, plugins: true },
  })
  // Mac : s'ouvre sur l'espace affiché, même par-dessus une app en plein écran
  if (isMacOS) panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  panel.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  panel.webContents.on('will-navigate', (e, to) => {
    if (!String(to).startsWith(origin + '/app/')) e.preventDefault()
  })
  panel.once('ready-to-show', () => {
    if (!panel || panel.isDestroyed()) return
    placePanel()
    panel.show()
  })
  panel.on('blur', () => panel && !panel.isDestroyed() && panel.hide())
  panel.on('hide', () => {
    panelHiddenAt = Date.now()
    clearTimeout(panelTimer)
    panelTimer = setTimeout(() => panel && !panel.isDestroyed() && !panel.isVisible() && panel.destroy(), 120_000)
  })
  panel.on('closed', () => {
    panel = null
  })
  void panel.loadURL(`${origin}/app/panel.html?k=${encodeURIComponent(core.adminToken)}`)
}

// Mac : icône du Dock selon le réglage. Sans elle, Flitdrop s'ouvre par son
// icône en haut de l'écran (jamais cachée si celle-ci n'a pas pu se poser).
const dockWanted = () => !tray || !core || core.cfg.showInDock !== false
function applyDock() {
  if (!app.dock) return
  const visible = !!win && !win.isDestroyed() && win.isVisible()
  if (!dockWanted() && !dockHidden) {
    dockHidden = true
    app.dock.hide()
    // Electron ignore hide() pendant la seconde qui suit un show()
    setTimeout(() => {
      if (dockHidden && !dockWanted() && app.dock.isVisible()) app.dock.hide()
    }, 1200)
    // macOS retire le premier plan à l'app : la fenêtre ouverte le reprend
    if (visible) setTimeout(() => showWindow(), 250)
  } else if (dockWanted() && dockHidden && visible) showWindow()
}

// Montre la fenêtre, et l'icône du Dock si elle était cachée (lancement à
// l'ouverture de session sur Mac).
function showWindow() {
  if (!win) return
  win.show()
  win.focus()
  if (isMacOS) app.focus({ steal: true })
  if (dockHidden && app.dock && dockWanted()) {
    dockHidden = false
    try {
      // l'icône revient ; la fenêtre reprend le premier plan une fois là
      Promise.resolve(app.dock.show())
        .then(() => {
          if (win && !win.isDestroyed()) win.focus()
        })
        .catch(() => {})
    } catch {
      // non critique
    }
  }
}

// ---------- lancement au démarrage ----------
// Windows et macOS : réglage du système (setLoginItemSettings). Linux : il ne
// fait rien, on pose nous-mêmes ~/.config/autostart/flitdrop.desktop.
const AUTOSTART_ARGS = ['--hidden']
// mise à jour posée toute seule : Flitdrop revient caché s'il l'était
const updatedFile = () => path.join(app.getPath('userData'), 'maj.json')
function justUpdated() {
  try {
    const u = JSON.parse(fs.readFileSync(updatedFile(), 'utf8'))
    fs.rmSync(updatedFile(), { force: true })
    return Date.now() - u.at < 10 * 60_000 ? u : null
  } catch {
    return null
  }
}
const linuxAutostartPath = () => host.linuxAutostartFile(process.env, os.homedir())
const linuxExec = () => host.linuxExecTarget(process.env.APPIMAGE, process.execPath)

function isAutoStart() {
  try {
    if (process.platform === 'linux') return !!host && host.isLinuxAutostart(linuxAutostartPath())
    // Windows : sans les mêmes arguments qu'à l'inscription, la réponse est fausse
    return !!app.getLoginItemSettings({ args: AUTOSTART_ARGS }).openAtLogin
  } catch {
    return false
  }
}

function setAutoStart(on) {
  try {
    if (process.platform === 'linux') {
      if (host) host.setLinuxAutostart(linuxAutostartPath(), on, linuxExec())
    } else {
      // démarre caché : Flitdrop attend en fond, comme AirDrop. Sur Mac les
      // arguments ne passent pas : openAsHidden (macOS 12 et avant) et
      // wasOpenedAtLogin (voir plus bas) le signalent.
      app.setLoginItemSettings({ openAtLogin: on, openAsHidden: on, args: AUTOSTART_ARGS })
    }
  } catch {
    // le menu relit l'état réel ci-dessous
  }
  syncLoginItemStatus()
  if (tray && process.platform === 'linux') tray.setContextMenu(buildTrayMenu())
}

// macOS 13 et plus : l'inscription peut attendre l'accord de la personne dans
// les réglages du système. On le dit dans les réglages de Flitdrop.
function syncLoginItemStatus() {
  if (!isMacOS || !core || typeof core.setHost !== 'function') return
  try {
    core.setHost({ loginItemNeedsApproval: app.getLoginItemSettings().status === 'requires-approval' })
  } catch {
    // statut inconnu : rien à signaler
  }
}

// ---------- nouvelle version sur Mac ----------
// Les apps Mac d'avant la notarisation ne peuvent pas se mettre à jour seules :
// electron-updater n'y installe rien (voir
// src/updater.js, qui ne tourne pas sur Mac). On lit la dernière version sur
// GitHub, 10 s après le lancement puis une fois par jour, et la fenêtre montre
// une carte discrète avec un bouton vers le bon .dmg.
function setupMacUpdates() {
  if (!isMacOS || !host || !host.MacUpdateWatch || !core || typeof core.setHost !== 'function') return
  const arch = host.macDownloadArch(process.arch, !!app.runningUnderARM64Translation)
  macUpdates = new host.MacUpdateWatch({
    check: () => host.checkMacUpdate({ current: app.getVersion(), arch }),
    // même réglage que les mises à jour automatiques de Windows et Linux
    enabled: () => !core || !core.cfg || core.cfg.autoUpdate !== false,
    onResult: (latest) => {
      macUpdate = latest
      core.setHost({ macUpdate: latest ? { version: latest.version } : null })
    },
  })
  macUpdates.start()
}

// « Vérifier les mises à jour » du menu, sur Mac : la carte si une version est
// sortie, sinon une notification « à jour ». GitHub injoignable : rien.
async function checkMacUpdateByHand() {
  if (!macUpdates) return
  const res = await macUpdates.checkNow()
  if (!res) return
  if (res.latest) {
    // la carte revient même après « Plus tard » : la personne vient de demander
    try {
      core.setHost({ macUpdate: { version: res.latest.version }, revealMacUpdate: true })
    } catch {
      // ancienne version du coeur : la fenêtre s'ouvre quand même
    }
    showWindow()
    return
  }
  try {
    new Notification({ title: tr('update.upToDate'), body: tr('update.upToDateBody', { v: app.getVersion() }) }).show()
  } catch {
    // notifications non critiques
  }
}

// La page demande une action du système (jamais une adresse de sa part)
function onHostAction(action) {
  if (action === 'openWindow') showWindow()
  else if (action === 'openPanel' && (!panel || panel.isDestroyed() || !panel.isVisible())) togglePanel()
  else if (action === 'trayMenu' && panel && !panel.isDestroyed()) buildTrayMenu().popup({ window: panel })
  else if (action === 'openMacUpdate' && macUpdate && macUpdate.url) {
    void shell.openExternal(macUpdate.url).catch(() => {})
  } else if (action === 'openLoginItems' && isMacOS) {
    void shell.openExternal('x-apple.systempreferences:com.apple.LoginItems-Settings.extension').catch(() => {})
  } else if (action === 'openReview' && host && host.reviewUrl) {
    // Store : fenêtre d'avis de l'app Microsoft Store ; autre Windows : fiche
    // du Store ; Mac et Linux : page GitHub. Le canal « store » est gardé
    // dans la config après une mise à jour.
    const channel = core && core.telemetry ? core.telemetry.channel() : installChannel()
    void shell.openExternal(host.reviewUrl(process.platform, channel)).catch(() => {})
  }
}

// fichiers passés en argument : clic-droit "Envoyer vers > Flitdrop" dans
// l'Explorateur Windows, "Ouvrir avec", ou glisser sur l'icône de l'app.
// « --to=<appareil> » : choisi dans le sous-menu Flitdrop du clic droit. Les
// dossiers aussi (le coeur en fait un .zip).
function extractShare(argv) {
  return host ? host.parseShareArgs(argv, app.isPackaged ? '' : app.getAppPath()) : { paths: [] }
}

// fichiers donnés avant que le coeur soit prêt (« Ouvrir avec », dépôt sur
// l'icône du Dock au démarrage) : gardés, puis partagés une fois prêt
const pendingShare = []
const pendingArgv = []

async function shareFiles(paths, to) {
  if (paths.length === 0) return
  if (!core) {
    pendingShare.push(...paths)
    return
  }
  const n = await core.addLocalFiles(paths, to)
  if (n > 0) core.telemetry.use('send_menu')
  // rien de relié : la fenêtre d'ajout s'ouvre, et les fichiers partent dès
  // que le téléphone est là
  if (core.sendTargets().length === 0 && win) {
    showWindow()
    win.webContents.executeJavaScript("document.querySelector('dialog[open], .modal:not(.hidden)') || (document.querySelector('.tile.add .pick') || document.getElementById('btnPair2'))?.click()").catch(() => {})
    return
  }
  // appareil choisi, et le seul à recevoir : son nom dans la notification
  const target = to ? core.sendTargets().find((d) => d.id === to) : undefined
  // Flitdrop Pro, version gratuite : limite du jour atteinte, le reste n'a
  // pas été ajouté. La fenêtre montre la carte ; une notification le dit.
  if (n < paths.length && core.license && typeof core.license.dailyLeft === 'function' && core.license.dailyLeft() <= 0) {
    try {
      new Notification({ title: tr('pro.limitToast'), body: tr('pro.notif.body') }).show()
    } catch {
      // les notifications ne sont pas critiques
    }
  }
  if (n > 0) {
    try {
      new Notification({
        title: target ? tr('notif.sendingTo', { name: target.name }) : n === 1 ? tr('notif.filesReady.one') : tr('notif.filesReady.other', { n }),
        body: target && target.computer ? (n === 1 ? path.basename(paths[0]) : tr('notif.items', { n })) : tr('notif.filesReadyBody'),
      }).show()
    } catch {
      // les notifications ne sont pas critiques
    }
  }
}

// Flitdrop dans le clic droit (Explorateur, Finder) : toujours là, à jour à
// chaque ajout, renommage ou retrait d'appareil. Jamais en développement : les
// menus viseraient Electron.
// Mac : une extension du Finder (mac-menu/), au premier niveau du clic droit.
// Si macOS ne l'a pas activée, les actions rapides prennent le relais.
const FINDER_ID = 'app.flitdrop.desktop.finder'
const finderDir = () => path.join(os.homedir(), '.flitdrop', 'menu')
const pluginkit = (...args) =>
  new Promise((resolve) => execFile('/usr/bin/pluginkit', args, { timeout: 10_000 }, (_e, out) => resolve(String(out || ''))))
let finderState = '' // '' pas encore regardé, 'on', 'off'
let finderWatch = null

async function enableFinderMenu(on) {
  const ext = path.resolve(process.execPath, '..', '..', 'PlugIns', 'FlitdropFinder.appex')
  if (!fs.existsSync(ext)) return false
  const mark = path.join(finderDir(), 'active')
  if (!on) {
    await pluginkit('-e', 'ignore', '-i', FINDER_ID)
    fs.rmSync(mark, { force: true })
    return false
  }
  // deux copies de Flitdrop sur ce Mac : macOS hésite entre leurs extensions
  // et n'en charge aucune. Seule celle de l'app ouverte reste inscrite.
  for (const m of (await pluginkit('-mADvv', '-i', FINDER_ID)).matchAll(/^\s*Path = (.+\/FlitdropFinder\.appex)\s*$/gm)) if (m[1] !== ext) await pluginkit('-r', m[1])
  await pluginkit('-a', ext)
  // activée une seule fois : coupée ensuite dans les Réglages de macOS, elle
  // le reste
  if (!fs.existsSync(mark)) {
    await pluginkit('-e', 'use', '-i', FINDER_ID)
    fs.writeFileSync(mark, '')
  }
  return /^\s*\+/m.test(await pluginkit('-m', '-i', FINDER_ID))
}

function takeFinderJobs() {
  if (!core || !host.takeFinderJobs) return
  for (const j of host.takeFinderJobs(finderDir())) void shareFiles(j.paths, j.to)
}

let menuQueue = Promise.resolve()
function syncContextMenu() {
  menuQueue = menuQueue.then(syncContextMenuNow).catch(() => {})
}
async function syncContextMenuNow() {
  if (!core || !host || !host.syncShellMenu || !app.isPackaged) return
  const on = !core.cfg || core.cfg.shellMenu !== false
  const devices = core.sendTargets()
  let targets = on ? devices : []
  if (on && devices.length === 0 && host.ANY_DEVICE) targets = [{ id: host.ANY_DEVICE, name: tr('menu.send') }]
  if (isMacOS && host.writeFinderList) {
    host.writeFinderList(finderDir(), devices, devices.length > 1 ? 'Flitdrop' : tr('menu.send'), tr('menu.sendTo', { name: '%@' }))
    const wanted = on ? 'on' : 'off'
    if (!finderState.startsWith(wanted)) finderState = (await enableFinderMenu(on)) ? 'on' : on ? 'on-sans' : 'off'
    if (finderState === 'on') {
      targets = []
      if (!finderWatch) finderWatch = fs.watch(finderDir(), () => takeFinderJobs())
    }
    takeFinderJobs()
  }
  await host.syncShellMenu(targets, {
    platform: process.platform,
    exe: process.execPath,
    appPath: isMacOS ? path.resolve(process.execPath, '..', '..', '..') : undefined,
    homeDir: os.homedir(),
    sendToDir: process.platform === 'win32' ? path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'SendTo') : undefined,
    writeShortcut: (file, o) => shell.writeShortcutLink(file, 'create', { target: o.target, args: o.args, icon: o.icon, iconIndex: o.iconIndex }),
    label: (name) => (name === tr('menu.send') ? name : tr('menu.sendTo', { name })),
  })
}

// fichiers et dossiers lâchés dans la fenêtre : la page remet les objets
// déposés, preload.cjs en tire les chemins (la page ne peut pas en inventer)
ipcMain.handle('flitdrop:share', async (e, paths, to) => {
  if (!win || e.sender !== win.webContents || !core || !Array.isArray(paths)) return 0
  const list = paths.filter((p) => typeof p === 'string' && path.isAbsolute(p)).slice(0, 2000)
  return core.addLocalFiles(list, typeof to === 'string' ? to : undefined)
})

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: tr('tray.open'), click: () => showWindow() },
    {
      label: tr('tray.openFolder'),
      click: () => {
        // dossier effacé ou clé USB retirée : recréé plutôt qu'un clic sans effet
        try {
          fs.mkdirSync(core.cfg.downloadDir, { recursive: true })
        } catch {
          // disque absent : openPath dira ce qu'il peut
        }
        void shell.openPath(core.cfg.downloadDir)
      },
    },
    { type: 'separator' },
    {
      label: tr('tray.autostart'),
      type: 'checkbox',
      checked: isAutoStart(),
      // passe par le coeur : la question de l'écran d'accueil est alors
      // répondue, et la fenêtre montre le nouvel état
      click: (item) => (core && core.setAutostart ? core.setAutostart(item.checked) : setAutoStart(item.checked)),
    },
    {
      label: tr('tray.checkUpdates'),
      click: () => {
        if (isMacOS) void checkMacUpdateByHand()
        else if (updater) updater.checkNow()
      },
    },
    { type: 'separator' },
    { label: tr('tray.quit'), click: () => { quitting = true; app.quit() } },
  ])
}

// App installée : on refuse le débogage à distance de Chromium (aucun fusible
// ne le couvre). Il ouvrirait la page de la fenêtre, qui porte le jeton admin.
if (app.isPackaged && (app.commandLine.hasSwitch('remote-debugging-port') || app.commandLine.hasSwitch('remote-debugging-pipe'))) {
  process.exit(1)
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_e, argv) => {
    if (!core) {
      pendingArgv.push(argv)
      return
    }
    const { paths, to } = extractShare(argv)
    if (paths.length > 0) {
      void shareFiles(paths, to)
    } else if (win) {
      showWindow()
    }
  })

  app.whenReady().then(async () => {
    // app installée : menu sans outils de développement (ils montraient le
    // jeton de la page). Le Mac garde ses menus d'app, d'édition (copier,
    // coller) et de fenêtre ; Windows et Linux n'en ont pas besoin.
    if (app.isPackaged) {
      Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null)
    }
    // macOS : lancé à l'ouverture de session (les arguments comme --hidden n'y
    // passent pas) ? On démarre discret : ni fenêtre ni icône dans le Dock
    // tant que la personne n'ouvre pas Flitdrop.
    let openedAtLogin = false
    if (isMacOS) {
      try {
        openedAtLogin = !!app.getLoginItemSettings().wasOpenedAtLogin
      } catch {
        openedAtLogin = false
      }
    }
    const updated = justUpdated()
    const startHidden = process.argv.includes('--hidden') || openedAtLogin || updated?.hidden === true
    if (isMacOS && startHidden && app.dock) {
      try {
        app.dock.hide()
        dockHidden = true
      } catch {
        dockHidden = false
      }
    }
    const bundle = require(path.join(__dirname, 'core', 'flitdrop.cjs'))
    const { startServer, ClipboardWatcher } = bundle
    host = bundle
    _t = bundle.t
    _resolveLang = bundle.resolveLang
    _langFrom = bundle.langFrom
    core = await startServer({
      quiet: true,
      // statistiques : version de l'app, canal d'installation, langue du système
      telemetry: { version: app.getVersion(), channel: installChannel(), systemLocale: app.getLocale() },
      // recopie d'une image de l'historique dans le presse-papiers système
      writeImageToClipboard: (png) => {
        try {
          clipboard.writeImage(nativeImage.createFromBuffer(png))
        } catch {
          // non critique
        }
      },
      // texte lu et écrit dans le processus, sans lancer de programme externe
      // (sauf Linux sous Wayland, voir usesExternalTextRead)
      clipboardText: usesExternalTextRead()
        ? undefined
        : { read: () => clipboard.readText(), write: (text) => clipboard.writeText(text) },
      // la surveillance unique ci-dessous appelle core.pollClipboard()
      manualClipboardPoll: true,
      // mot de passe copié depuis un gestionnaire (marque du système) : jamais
      // envoyé à un téléphone, même par « Envoyer mon presse-papiers »
      clipboardConcealed: () => !!bundle.isConcealedClipboard && bundle.isConcealedClipboard(clipboard, process.platform),
      // une fonction presse-papiers rallumée : vérification tout de suite
      onSettingsChanged: () => {
        if (clipWatcher) clipWatcher.poke()
        syncContextMenu()
        followTheme()
        applyDock()
      },
      onEvent: onCoreEvent,
      // barre d'espace dans l'historique : Coup d'œil du Mac
      ...(isMacOS
        ? {
            previewPath: (file, name) => {
              if (!win || win.isDestroyed()) return
              // un aperçu déjà ouvert garde l'ancien fichier : fermé d'abord
              win.closeFilePreview()
              setTimeout(() => {
                if (win && !win.isDestroyed()) win.previewFile(file, name)
              }, previewed ? 300 : 0)
              previewed = true
            },
          }
        : {}),
      // Windows, Linux, et « Voir en grand » du panneau sur Mac
      openViewer,
      // autres ordinateurs Flitdrop du réseau, et menus du clic droit
      discovery: true,
      onDevicesChanged: () => syncContextMenu(),
      // boutons de la page : .dmg d'une nouvelle version, réglages de macOS,
      // page où laisser une note
      onHostAction,
      // lancement à l'ouverture de session : proposé coché sur l'écran
      // d'accueil d'une installation neuve, jamais changé sans réponse
      autostart: { get: () => isAutoStart(), set: (on) => setAutoStart(on) },
      // Flitdrop Pro : licence, essai, limite du jour (voir core/license.ts).
      // Dossier de données de l'app : deuxième emplacement du début de
      // l'essai (macOS, Linux ; Windows : le registre de l'utilisateur).
      // Variables FLITDROP_LICENSE_* de développement (racine des licences,
      // clé publique du bac à sable, voir docs/licence.md) : jamais dans
      // l'app empaquetée, qui ne connaît que flitdrop.com et la clé de
      // production.
      license: {
        userDataDir: app.getPath('userData'),
        systemLocale: preferredLocale(),
        allowEnvOverride: !app.isPackaged,
      },
      // page d'achat de Flitdrop Pro : navigateur du système (adresse
      // construite par le coeur, jamais venue de la page) ; « Nous écrire » :
      // la messagerie, vers l'adresse fixe du support seulement
      openExternal: (url) => {
        if (typeof url === 'string' && /^https:\/\//i.test(url)) void shell.openExternal(url).catch(() => {})
        else if (typeof url === 'string' && /^mailto:contact@flitdrop\.com\?subject=[A-Za-z0-9%]+$/.test(url)) void shell.openExternal(url).catch(() => {})
        else if (!app.isPackaged && typeof url === 'string' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url)) void shell.openExternal(url).catch(() => {})
      },
      // lien copié (historique du presse-papiers) : http(s) seulement, relu par
      // l'analyseur d'adresses, ouvert par le navigateur du système
      openLink: (url) => {
        try {
          const u = new URL(String(url))
          if (u.protocol === 'http:' || u.protocol === 'https:') void shell.openExternal(u.href).catch(() => {})
        } catch {
          // adresse illisible : rien n'est ouvert
        }
      },
      // « Changer » le dossier de réception : le sélecteur du système, jamais un
      // chemin à taper
      pickFolder: async (current) => {
        const r = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, {
          defaultPath: current,
          properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'],
        })
        return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
      },
      openPath: (dir) => {
        if (typeof dir === 'string') void shell.openPath(dir).catch(() => {})
      },
      revealPath: (file) => {
        if (typeof file === 'string') shell.showItemInFolder(file)
      },
      // miniature du système pour la barre latérale : HEIC et vidéos compris
      // (macOS, Windows ; Linux n'en a pas, le PC sert alors le fichier
      // lui-même quand c'est une image que la fenêtre sait afficher)
      thumbnail: async (file, size) => {
        if (typeof file !== 'string' || process.platform === 'linux') return null
        const img = await nativeImage.createThumbnailFromPath(file, { width: size, height: size })
        // JPEG : dix fois plus léger pour la galerie ; les petites restent en
        // PNG, elles gardent la transparence
        return img.isEmpty() ? null : size > 160 && !/\.(png|webp|gif|avif)$/i.test(file) ? img.toJPEG(size > 1000 ? 92 : 84) : img.toPNG()
      },
      // Windows : pare-feu vérifié une fois quand aucun téléphone n'arrive, et
      // réparé seulement sur « Réparer » (règles de cet exécutable, pour le
      // réseau de la dernière vérification)
      firewall:
        process.platform === 'win32' && bundle.checkWindowsFirewall && bundle.repairWindowsFirewall
          ? {
              check: (ip) => bundle.checkWindowsFirewall({ exe: process.execPath, ip }),
              repair: (status) => bundle.repairWindowsFirewall({ exe: process.execPath, status }),
            }
          : undefined,
    })
    core.telemetry.measure('start_ms', process.uptime() * 1000)
    // mémoire de toute l'application, relevée une fois par heure
    setInterval(() => core.telemetry.measure('memory_mb', app.getAppMetrics().reduce((a, m) => a + m.memory.workingSetSize, 0) / 1024), 3600_000).unref()
    repairShortcut()
    syncContextMenu()
    watchClipboard(ClipboardWatcher)
    watchTransfers()
    syncLoginItemStatus()
    // Linux : l'AppImage mise à jour change de nom, le démarrage suit
    if (process.platform === 'linux' && host.refreshLinuxAutostart) {
      try {
        host.refreshLinuxAutostart(linuxAutostartPath(), linuxExec())
      } catch {
        // non critique
      }
    }
    // auto-update : vérifie/télécharge la dernière version publiée sur GitHub,
    // l'installe d'elle-même au bon moment. Windows et Linux (AppImage). Sur Mac, l'app n'est
    // pas notarisée : pas d'electron-updater, une carte « Nouvelle version ».
    if (isMacOS) {
      setupMacUpdates()
    } else {
      try {
        const { setupAutoUpdate } = require(path.join(__dirname, 'updater.cjs'))
        updater = setupAutoUpdate({
          app,
          Notification,
          tr,
          isEnabled: () => !core || !core.cfg || core.cfg.autoUpdate !== false,
          getWin: () => win,
          isBusy: () => Date.now() - lastByte < 60_000 || !!(viewer && !viewer.isDestroyed()),
          idle: () => powerMonitor.getSystemIdleTime(),
          beforeInstall: (wasHidden) => {
            quitting = true
            try {
              fs.writeFileSync(updatedFile(), JSON.stringify({ hidden: wasHidden, at: Date.now() }))
            } catch {
              // au pire, la fenêtre s'ouvre après la mise à jour
            }
          },
          // Linux : l'AppImage installée à la fermeture change de nom, le
          // démarrage automatique la suit avant la sortie
          onAppImageRenamed: (newPath) => {
            if (process.platform === 'linux' && host && host.followRenamedAppImage) host.followRenamedAppImage(linuxAutostartPath(), newPath)
          },
        })
      } catch {
        // l'app fonctionne même si l'auto-update échoue à s'initialiser
      }
    }
    const isMac = process.platform === 'darwin'
    const isWin = process.platform === 'win32'
    const osTag = isMac ? 'mac' : isWin ? 'win' : 'linux'
    // l'interface web sait sur quel OS elle tourne pour servir le bon skin natif
    const url = `http://127.0.0.1:${core.port}/app/?k=${encodeURIComponent(core.adminToken)}&os=${osTag}`
    /** @type {import('electron').BrowserWindowConstructorOptions} */
    const winOpts = {
      width: 1160,
      height: 760,
      minWidth: 420,
      minHeight: 560,
      autoHideMenuBar: true,
      title: 'Flitdrop',
      show: false,
      // Windows exige un .ico pour l'icône de fenêtre/barre des tâches ; un .png
      // y laisse l'icône par défaut. macOS/Linux prennent le .png.
      icon: path.join(__dirname, 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: true, plugins: true, preload: path.join(__dirname, 'preload.cjs') },
      // démarrage caché : la page ne dessine rien (ni l'animation du radar)
      // avant la première ouverture. Seulement dans ce cas : sinon
      // 'ready-to-show' ne viendrait jamais et la fenêtre ne s'afficherait pas.
      paintWhenInitiallyHidden: !startHidden,
    }
    // la page est opaque : un fond uni (celui de la page, clair ou sombre) évite
    // le flash à l'ouverture et épargne la carte graphique, que les matériaux
    // translucides (vibrancy, Mica) faisaient travailler en permanence
    followTheme()
    winOpts.backgroundColor = nativeTheme.shouldUseDarkColors ? '#0a1022' : '#f6f9ff'
    if (isMac) {
      winOpts.titleBarStyle = 'hiddenInset'
      winOpts.trafficLightPosition = { x: 18, y: 18 }
    } else if (isWin) {
      // comme sur Mac : la page monte jusqu'en haut, Windows ne dessine que
      // ses trois boutons par-dessus
      winOpts.titleBarStyle = 'hidden'
      winOpts.titleBarOverlay = titleBarLook()
    }
    win = new BrowserWindow(winOpts)
    // la fenêtre ne montre que la page de Flitdrop : ni nouvelle fenêtre, ni
    // navigation ailleurs, ni demande d'autorisation hors presse-papiers
    const home = new URL(url).origin + '/app/'
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.webContents.on('will-navigate', (e, to) => {
      if (!String(to).startsWith(home)) e.preventDefault()
    })
    win.webContents.session.setPermissionRequestHandler((_wc, permission, done) => {
      done(permission === 'clipboard-sanitized-write' || permission === 'clipboard-read')
    })
    // page plantée : rechargée (au plus 3 fois par lancement) au lieu d'une
    // fenêtre vide jusqu'au redémarrage
    let reloads = 0
    win.webContents.on('render-process-gone', (_e, details) => {
      if (quitting || !details || details.reason === 'clean-exit' || reloads >= 3) return
      reloads++
      setTimeout(() => {
        if (win && !win.isDestroyed()) win.loadURL(url)
      }, 500)
    })
    // images d'une version précédente encore en cache : on repart à neuf
    void win.webContents.session.clearCache().catch(() => {}).then(() => {
      if (win && !win.isDestroyed()) win.loadURL(url)
    })
    // apparition sans flash blanc : on montre la fenêtre une fois prête
    win.once('ready-to-show', () => {
      if (!startHidden) win.show()
    })
    // réglages de démarrage modifiés dans macOS pendant que Flitdrop tourne :
    // relus à chaque retour sur la fenêtre
    win.on('focus', syncLoginItemStatus)
    // fermer la fenêtre = passer en arrière-plan (la réception continue)
    win.on('close', (e) => {
      if (!quitting) {
        e.preventDefault()
        win.hide()
      }
    })

    try {
      // macOS : image "template" monochrome (le système la teinte + la dimensionne
      // comme les icônes natives). Windows/Linux : l'icône couleur.
      const trayImg =
        process.platform === 'darwin'
          ? nativeImage.createFromPath(path.join(__dirname, 'build', 'trayTemplate.png'))
          : nativeImage.createFromPath(path.join(__dirname, 'build', 'tray.png'))
      if (process.platform === 'darwin') trayImg.setTemplateImage(true)
      tray = new Tray(trayImg)
      tray.setToolTip(tr('tray.tip'))
      if (process.platform === 'linux') {
        // Linux n'annonce pas le clic sur l'icône : le menu, seul
        tray.setContextMenu(buildTrayMenu())
      } else {
        if (isMacOS) tray.setIgnoreDoubleClickEvents(true)
        tray.on('click', togglePanel)
        tray.on('right-click', () => tray.popUpContextMenu(buildTrayMenu()))
      }
      tray.on('double-click', () => showWindow())
    } catch {
      // pas bloquant si l'icône de zone de notification échoue
    }
    applyDock()

    // fichiers passés au tout premier lancement (Envoyer vers, Ouvrir avec)
    for (const argv of [process.argv, ...pendingArgv.splice(0)]) {
      const { paths, to } = extractShare(argv)
      await shareFiles(paths, to)
    }
    await shareFiles(pendingShare.splice(0))

    app.on('activate', () => { if (win) showWindow() })
  }).catch((err) => {
    const { dialog } = require('electron')
    dialog.showErrorBox('Flitdrop', tr('dialog.startFailed', { msg: err && err.message ? err.message : String(err) }))
    quitting = true
    app.quit()
  })

  // macOS : fichiers glissés sur l'icône du Dock
  app.on('open-file', (e, p) => {
    e.preventDefault()
    void shareFiles([p])
  })

  app.on('window-all-closed', () => {
    // rester actif en arrière-plan pour continuer à recevoir
  })

  app.on('before-quit', async () => {
    quitting = true
    if (clipWatcher) clipWatcher.stop()
    if (keepAwake) keepAwake.stop()
    if (macUpdates) macUpdates.stop()
    if (core) await core.close().catch(() => {})
  })
}
