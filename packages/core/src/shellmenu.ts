// « Envoyer vers mon iPhone » dans le clic droit de l'Explorateur Windows et du
// Finder : une entrée par appareil, tenue à jour quand on en ajoute, renomme
// ou retire un.
//
// Windows : un sous-menu « Flitdrop » (registre de l'utilisateur, sans droits
// d'administrateur) et une ligne par appareil dans « Envoyer vers ». Windows 11 :
// en plus, le premier niveau du clic droit et « Partager » (apps/desktop/win-menu).
// macOS : une action rapide par appareil dans ~/Library/Services.
//
// Le nom d'un appareil vient d'une autre machine : il ne sert que d'étiquette
// affichée. Seul l'identifiant (lettres, chiffres, - et _) entre dans une
// commande ou un script.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface MenuTarget {
  id: string
  name: string
}

/** Aucun appareil relié : l'entrée reste là, et l'app propose d'en ajouter
 *  un (les fichiers choisis partent dès qu'il est relié). */
export const ANY_DEVICE = 'any-device'

const safeId = (id: string): boolean => /^[A-Za-z0-9_-]{4,64}$/.test(id)
/** 12 appareils au plus : un menu plus long ne se lit plus. */
const usable = (list: MenuTarget[]): MenuTarget[] => list.filter((t) => safeId(t.id)).slice(0, 12)

/** Nom de fichier lisible et sans caractère interdit, unique dans la liste. */
function fileLabels(list: MenuTarget[]): Map<string, string> {
  const out = new Map<string, string>()
  const used = new Set<string>()
  for (const t of list) {
    const base = t.name.replace(/[\\/:*?"<>|%\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 40) || 'Flitdrop'
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} ${n}`
    used.add(name.toLowerCase())
    out.set(t.id, name)
  }
  return out
}

// ---------- Windows ----------

const WIN_ROOTS = ['HKCU\\Software\\Classes\\*\\shell\\Flitdrop', 'HKCU\\Software\\Classes\\Directory\\shell\\Flitdrop']
export const SENDTO_SUFFIX = ' (Flitdrop).lnk'

/** Appels de reg.exe (arguments séparés, aucun interpréteur de commandes). */
export function windowsRegistryCalls(targets: MenuTarget[], exe: string, label: (name: string) => string = (n) => n): string[][] {
  const calls: string[][] = WIN_ROOTS.map((r) => ['delete', r, '/f'])
  const list = usable(targets)
  if (list.length === 0 || exe.includes('"')) return calls
  const set = (key: string, name: string, data: string) => calls.push(['add', key, ...(name ? ['/v', name] : ['/ve']), '/t', 'REG_SZ', '/d', data, '/f'])
  // « & » souligne une lettre, « @ » en tête lit une ressource de DLL
  const text = (n: string) => n.replace(/[\u0000-\u001f]/g, ' ').replace(/^@+/, '').replace(/&/g, '&&').trim() || 'Flitdrop'
  for (const root of WIN_ROOTS) {
    set(root, 'Icon', `"${exe}",0`)
    // un seul choix : directement dans le clic droit, sans sous-menu
    if (list.length === 1) {
      set(root, 'MUIVerb', text(label(list[0]!.name)))
      set(root, 'MultiSelectModel', 'Player')
      set(`${root}\\command`, '', `"${exe}" --to=${list[0]!.id} "%1"`)
      continue
    }
    set(root, 'MUIVerb', 'Flitdrop')
    set(root, 'SubCommands', '')
    set(root, 'MultiSelectModel', 'Player')
    list.forEach((t, i) => {
      const key = `${root}\\shell\\${String(i + 1).padStart(2, '0')}`
      set(key, 'MUIVerb', text(t.name))
      set(key, 'MultiSelectModel', 'Player')
      set(`${key}\\command`, '', `"${exe}" --to=${t.id} "%1"`)
    })
  }
  return calls
}

export interface WinLink {
  file: string
  args: string
}
export function windowsSendToLinks(targets: MenuTarget[]): WinLink[] {
  const list = usable(targets)
  const names = fileLabels(list)
  return list.map((t) => ({ file: names.get(t.id)! + SENDTO_SUFFIX, args: `--to=${t.id}` }))
}

// ---------- Windows 11 : premier niveau du clic droit et « Partager » ----------

// Une DLL, un petit programme et un paquet signé, posés par l'installeur dans
// « win-menu » à côté de Flitdrop.exe. Le paquet est inscrit pour la personne,
// sans droits d'administrateur. Tout échec laisse l'ancien menu tel quel.
const WIN11_BUILD = 22000
export const WIN_PACKAGE = 'CCsGlobal.Flitdrop.Menu'
const PS_START = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; "
const PS_REMOVE = `Get-AppxPackage -Name ${WIN_PACKAGE} | Remove-AppxPackage`
// les chemins passent par l'environnement, jamais dans le script
const PS_ADD = `${PS_REMOVE}; Add-AppxPackage -Path $env:FLITDROP_MSIX -ExternalLocation $env:FLITDROP_MENU; if (-not (Get-AppxPackage -Name ${WIN_PACKAGE})) { exit 1 }`

/** Liste lue par la DLL à chaque clic droit : le titre, puis une ligne
 *  « identifiant, tabulation, texte » par appareil. « & » est doublé : seul,
 *  l'Explorateur l'avale. */
export function windowsMenuList(targets: MenuTarget[], label: (name: string) => string): string {
  const list = usable(targets)
  const text = (n: string) => n.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim().slice(0, 200).replace(/&/g, '&&') || 'Flitdrop'
  return ['Flitdrop', ...list.map((t) => `${t.id}\t${text(list.length === 1 ? label(t.name) : t.name)}`), ''].join('\n')
}

const powershell = (script: string, env: Record<string, string>): Promise<boolean> =>
  new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    // PSModulePath d'un autre PowerShell : ses modules ne se chargent pas ici
    const { PSModulePath: _, ...rest } = process.env
    execFile(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_START + script], { windowsHide: true, timeout: 90_000, env: { ...rest, ...env } }, (e) => resolve(!e))
  })

/** Inscrit ou retire le paquet. Rien à faire si ce paquet précis est déjà
 *  inscrit depuis ce dossier : une marque à côté de la DLL le retient, et part
 *  avec elle à la désinstallation. Rend `true` si le menu moderne est en
 *  place : l'ancien ferait alors doublon dans « Afficher plus d'options ». */
export async function syncModernMenu(targets: MenuTarget[], o: { exe: string; homeDir: string; label: (name: string) => string; release?: string; run?: typeof powershell }): Promise<boolean> {
  const dir = path.join(path.dirname(o.exe), 'win-menu')
  const msix = path.join(dir, 'flitdrop-menu.msix')
  if (Number((o.release ?? os.release()).split('.')[2]) < WIN11_BUILD || (process as { windowsStore?: boolean }).windowsStore || !fs.existsSync(msix)) return false
  const run = o.run ?? powershell
  const mark = path.join(dir, 'inscrit')
  const before = fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : ''
  if (usable(targets).length === 0) {
    if (before && (await run(PS_REMOVE, {}))) fs.rmSync(mark, { force: true })
    return false
  }
  const list = path.join(o.homeDir, '.flitdrop', 'menu', 'liste-windows.txt')
  fs.mkdirSync(path.dirname(list), { recursive: true })
  fs.writeFileSync(`${list}.tmp`, windowsMenuList(targets, o.label))
  fs.renameSync(`${list}.tmp`, list)
  const now = `${createHash('sha256').update(fs.readFileSync(msix)).digest('hex')} ${dir}`
  if (before === now) return true
  if (!(await run(PS_ADD, { FLITDROP_MSIX: msix, FLITDROP_MENU: dir }))) return false
  fs.writeFileSync(mark, now)
  return true
}

/** Grande sélection : les chemins déposés par la DLL (`--envoi=<dépôt>`), pris
 *  une seule fois. Un dépôt de plus de 5 minutes est oublié. */
function takeWindowsJob(dir: string, id: string): string[] {
  const file = path.join(dir, `envoi-${id}.txt`)
  try {
    const old = Date.now() - fs.statSync(file).mtimeMs > 5 * 60_000
    const lines = old ? [] : fs.readFileSync(file, 'utf8').split('\n')
    return lines.filter((p) => path.isAbsolute(p)).slice(0, 2000)
  } catch {
    return []
  } finally {
    fs.rmSync(file, { force: true })
  }
}

// ---------- macOS ----------

export const MAC_PREFIX = 'Flitdrop - '
const xml = (s: string): string => s.replace(/[\u0000-\u001f]/g, ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** Paquet « action rapide » (Automator) : Info.plist et document.wflow. */
export function macService(t: MenuTarget, label: string, appPath: string): { info: string; flow: string } {
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n'
  const info = `${head}<dict>
<key>CFBundleIdentifier</key><string>app.flitdrop.service.${t.id.replace(/_/g, '-')}</string>
<key>CFBundleName</key><string>${xml(label)}</string>
<key>CFBundlePackageType</key><string>BNDL</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>NSServices</key><array><dict>
<key>NSMenuItem</key><dict><key>default</key><string>${xml(label)}</string></dict>
<key>NSMessage</key><string>runWorkflowAsService</string>
<key>NSRequiredContext</key><dict><key>NSApplicationIdentifier</key><string>com.apple.finder</string></dict>
<key>NSSendFileTypes</key><array><string>public.item</string></array>
</dict></array>
</dict></plist>
`
  const script = `/usr/bin/open -n -a ${shellQuote(appPath)} --args --to=${t.id} "$@"`
  const flow = `${head}<dict>
<key>AMApplicationBuild</key><string>523</string>
<key>AMApplicationVersion</key><string>2.10</string>
<key>AMDocumentVersion</key><string>2</string>
<key>actions</key><array><dict><key>action</key><dict>
<key>AMAccepts</key><dict><key>Container</key><string>List</string><key>Optional</key><true/><key>Types</key><array><string>com.apple.cocoa.string</string></array></dict>
<key>AMActionVersion</key><string>2.0.3</string>
<key>AMApplication</key><array><string>Automator</string></array>
<key>AMParameterProperties</key><dict><key>COMMAND_STRING</key><dict/><key>CheckedForUserDefaultShell</key><dict/><key>inputMethod</key><dict/><key>shell</key><dict/><key>source</key><dict/></dict>
<key>AMProvides</key><dict><key>Container</key><string>List</string><key>Types</key><array><string>com.apple.cocoa.string</string></array></dict>
<key>ActionBundlePath</key><string>/System/Library/Automator/Run Shell Script.action</string>
<key>ActionName</key><string>Run Shell Script</string>
<key>ActionParameters</key><dict>
<key>COMMAND_STRING</key><string>${xml(script)}</string>
<key>CheckedForUserDefaultShell</key><true/>
<key>inputMethod</key><integer>1</integer>
<key>shell</key><string>/bin/sh</string>
<key>source</key><string></string>
</dict>
<key>BundleIdentifier</key><string>com.apple.RunShellScript</string>
<key>CFBundleVersion</key><string>2.0.3</string>
<key>CanShowSelectedItemsWhenRun</key><false/>
<key>CanShowWhenRun</key><true/>
<key>Category</key><array><string>AMCategoryUtilities</string></array>
<key>Class Name</key><string>RunShellScriptAction</string>
<key>InputUUID</key><string>5E0A5B0E-0000-4000-8000-000000000001</string>
<key>OutputUUID</key><string>5E0A5B0E-0000-4000-8000-000000000002</string>
<key>UUID</key><string>5E0A5B0E-0000-4000-8000-000000000003</string>
<key>isViewVisible</key><integer>1</integer>
</dict></dict></array>
<key>connectors</key><dict/>
<key>workflowMetaData</key><dict>
<key>serviceApplicationBundleID</key><string>com.apple.finder</string>
<key>serviceInputTypeIdentifier</key><string>com.apple.Automator.fileSystemObject</string>
<key>serviceOutputTypeIdentifier</key><string>com.apple.Automator.nothing</string>
<key>serviceProcessesInput</key><integer>0</integer>
<key>workflowTypeIdentifier</key><string>com.apple.Automator.servicesMenu</string>
</dict>
</dict></plist>
`
  return { info, flow }
}

/** Met ~/Library/Services en accord avec la liste. Ne touche qu'aux paquets
 *  posés par Flitdrop. Rend `true` si quelque chose a changé. */
export function syncMacServices(dir: string, targets: MenuTarget[], appPath: string, label: (name: string) => string): boolean {
  const list = usable(targets)
  const names = fileLabels(list)
  const wanted = new Map<string, { info: string; flow: string }>()
  for (const t of list) wanted.set(`${MAC_PREFIX}${names.get(t.id)}.workflow`, macService(t, label(t.name), appPath))
  let changed = false
  let present: string[] = []
  try {
    present = fs.readdirSync(dir).filter((f) => f.startsWith(MAC_PREFIX) && f.endsWith('.workflow'))
  } catch {
    // dossier pas encore créé
  }
  for (const f of present) {
    if (wanted.has(f)) continue
    fs.rmSync(path.join(dir, f), { recursive: true, force: true })
    changed = true
  }
  for (const [f, w] of wanted) {
    const c = path.join(dir, f, 'Contents')
    const files: [string, string][] = [
      [path.join(c, 'Info.plist'), w.info],
      [path.join(c, 'document.wflow'), w.flow],
    ]
    for (const [file, data] of files) {
      let old = ''
      try {
        old = fs.readFileSync(file, 'utf8')
      } catch {
        // nouveau
      }
      if (old === data) continue
      fs.mkdirSync(c, { recursive: true })
      fs.writeFileSync(file, data)
      changed = true
    }
  }
  return changed
}

// ---------- application ----------

export interface ShellMenuOptions {
  platform: NodeJS.Platform
  exe: string
  /** macOS : chemin du .app */
  appPath?: string
  homeDir: string
  /** Windows : dossier « Envoyer vers » */
  sendToDir?: string
  writeShortcut?: (file: string, opts: { target: string; args: string; icon: string; iconIndex: number }) => void
  label: (name: string) => string
}

const run = (cmd: string, args: string[]): Promise<void> => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, () => resolve()))

let queue: Promise<void> = Promise.resolve()
let lastKey = ''
/** Met les menus en accord avec la liste (vide : tout est retiré). Un passage
 *  à la fois, et rien du tout si la liste n'a pas changé. */
export function syncShellMenu(targets: MenuTarget[], o: ShellMenuOptions): Promise<void> {
  const key = JSON.stringify([o.exe, o.appPath, usable(targets).map((t) => [t.id, t.name, o.label(t.name)])])
  if (key === lastKey) return queue
  lastKey = key
  queue = queue.then(async () => {
    try {
      if (o.platform === 'darwin' && o.appPath) {
        if (syncMacServices(path.join(o.homeDir, 'Library', 'Services'), targets, o.appPath, o.label)) await run('/System/Library/CoreServices/pbs', ['-update'])
      } else if (o.platform === 'win32') {
        const modern = await syncModernMenu(targets, o).catch(() => false)
        for (const args of windowsRegistryCalls(modern ? [] : targets, o.exe, o.label)) await run('reg.exe', args)
        if (o.sendToDir && o.writeShortcut) {
          const links = windowsSendToLinks(targets)
          for (const f of fs.readdirSync(o.sendToDir)) if (f.endsWith(SENDTO_SUFFIX) && !links.some((l) => l.file === f)) fs.rmSync(path.join(o.sendToDir, f), { force: true })
          for (const l of links) o.writeShortcut(path.join(o.sendToDir, l.file), { target: o.exe, args: l.args, icon: o.exe, iconIndex: 0 })
        }
      }
    } catch {
      // menus du système non critiques ; nouvel essai au prochain changement
      lastKey = ''
    }
  })
  return queue
}

// ---------- extension du Finder (apps/desktop/mac-menu) ----------

export interface FinderTarget extends MenuTarget {
  kind: 'phone' | 'tablet' | 'computer'
}
const JOB_RE = /^envoi-[0-9A-Fa-f-]{36}\.json$/

/** Liste lue par l'extension à chaque clic droit. */
export function writeFinderList(dir: string, targets: FinderTarget[], title: string, sendTo: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const data = JSON.stringify({ title, sendTo, devices: targets.filter((t) => safeId(t.id)).slice(0, 12).map(({ id, name, kind }) => ({ id, name, kind })) })
  const file = path.join(dir, 'liste.json')
  try {
    if (fs.readFileSync(file, 'utf8') === data) return
  } catch {
    // première fois
  }
  fs.writeFileSync(`${file}.tmp`, data, { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
}

/** Demandes déposées par l'extension : prises une seule fois. Une demande
 *  de plus de 5 minutes (app restée fermée) est oubliée, jamais envoyée par
 *  surprise. */
export function takeFinderJobs(dir: string, now = Date.now()): { to?: string; paths: string[] }[] {
  const out: { to?: string; paths: string[] }[] = []
  let names: string[] = []
  try {
    names = fs.readdirSync(dir).filter((n) => JOB_RE.test(n))
  } catch {
    return out
  }
  for (const n of names) {
    const file = path.join(dir, n)
    try {
      const age = now - fs.statSync(file).mtimeMs
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { to?: unknown; paths?: unknown }
      fs.rmSync(file, { force: true })
      if (age > 5 * 60_000 || !Array.isArray(raw.paths)) continue
      const paths = raw.paths.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p) && fs.existsSync(p)).slice(0, 2000)
      const to = typeof raw.to === 'string' && safeId(raw.to) ? raw.to : undefined
      if (paths.length > 0) out.push({ to, paths })
    } catch {
      fs.rmSync(file, { force: true })
    }
  }
  return out
}

/** `--to=<appareil>` et chemins passés par le clic droit. Les dossiers sont
 *  acceptés seulement en chemin complet (jamais « . » en développement). */
export function parseShareArgs(argv: string[], self = '', jobs = path.join(os.homedir(), '.flitdrop', 'menu')): { to?: string; paths: string[] } {
  let to: string | undefined
  const paths: string[] = []
  const args = argv.slice(1).flatMap((a) => {
    const m = typeof a === 'string' && /^--envoi=([0-9A-Fa-f-]{36})$/.exec(a)
    return m ? takeWindowsJob(jobs, m[1]!) : [a]
  })
  for (const a of args) {
    if (typeof a !== 'string') continue
    const m = /^--to=([A-Za-z0-9_-]{4,64})$/.exec(a)
    if (m) to = m[1]
    if (a.startsWith('-')) continue
    try {
      const st = fs.statSync(a)
      if (st.isFile() || (st.isDirectory() && path.isAbsolute(a) && path.resolve(a) !== path.resolve(self || '/'))) paths.push(a)
    } catch {
      // argument d'Electron ou fichier disparu
    }
  }
  return { to: to === ANY_DEVICE ? undefined : to, paths }
}
