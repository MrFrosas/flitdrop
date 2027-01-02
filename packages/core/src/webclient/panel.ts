// Panneau ouvert par l'icône de la barre : les derniers fichiers reçus, leur
// dossier, et l'application. Un clic ouvre le fichier. Rien ne tourne caché.
import { t as tr, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { fileKind, isMute, isShot } from './files.js'

interface Item { id: string; name: string; ts: string; device?: string; media: boolean }
interface Panel { lang: string; theme: string; devices: { id: string; name: string }[]; items: Item[] }

const $ = (id: string) => document.getElementById(id)!
let lang: Lang = langFrom(navigator.language)
const t = (key: string, params?: Record<string, string | number>) => tr(lang, key, params)
const post = (route: string, body: object = {}) =>
  fetch('/api/admin' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const shownName = (name: string) =>
  isShot(name) ? t('hist.shot') : isMute(name) ? t(fileKind(name).cls === 'video' ? 'hist.video' : 'hist.photo') : name
const FOLDER = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.600l1.800 2H16a1.500 1.500 0 0 1 1.500 1.500v7A1.500 1.500 0 0 1 16 16H4a1.500 1.500 0 0 1-1.500-1.500z" fill="none" stroke="currentColor" stroke-width="1.500" stroke-linejoin="round"/></svg>'
const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.500 5.500v13l10.500-6.500z" fill="currentColor"/></svg>'

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const e = document.createElement(tag)
  e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function cell(it: Item, first: boolean): HTMLElement {
  const kind = fileKind(it.name).cls
  const box = el('div', 'cell')
  const open = el('button', 'open')
  open.type = 'button'
  open.title = it.name
  open.setAttribute('aria-label', it.name)
  open.onclick = async () => {
    // fichier déplacé entre-temps : la liste se remet à jour
    if (!(await post('/open-received', { id: it.id })).ok) void load()
  }
  const art = el('img', 'art')
  art.alt = ''
  art.src = `/assets/art/f-${kind}.webp`
  const words = el('span', 'words')
  words.append(el('span', 'name', shownName(it.name)))
  if (first && it.device) words.append(el('span', 'from', it.device))
  open.append(art, words)
  if (it.media) {
    const pic = el('img', 'pic')
    pic.alt = ''
    pic.onload = () => {
      box.classList.add('photo')
      art.remove()
      // les petites photos parlent d'elles-mêmes
      if (!first) words.remove()
      open.prepend(pic)
      if (kind === 'video') {
        const play = el('span', 'play')
        play.innerHTML = PLAY
        open.append(play)
      }
    }
    pic.src = `/api/admin/thumb/${encodeURIComponent(it.id)}?s=480`
  }
  const reveal = el('button', 'hbtn icon reveal')
  reveal.type = 'button'
  reveal.title = t('file.reveal')
  reveal.setAttribute('aria-label', t('file.reveal'))
  reveal.innerHTML = FOLDER
  reveal.onclick = () => void post('/open-received', { id: it.id, reveal: true })
  box.append(open, reveal)
  return box
}

let devices = new Map<string, string>()
let shown = ''
async function load() {
  const r = await fetch('/api/admin/panel')
  if (!r.ok) return
  const d = (await r.json()) as Panel
  lang = resolveLang(d.lang, langFrom(navigator.language))
  if (d.theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', d.theme)
  applyI18n(lang)
  devices = new Map(d.devices.map((x) => [x.id, x.name]))
  const none = d.items.length === 0
  const alone = none && d.devices.length === 0
  $('noneTitle').textContent = t(alone ? 'home.emptyTitle' : 'panel.empty')
  $('noneBody').textContent = t(alone ? 'home.emptyBody' : 'panel.emptyBody')
  $('none').classList.toggle('hidden', !none)
  $('wall').classList.toggle('hidden', none)
  // rien de neuf : les images restent en place, sans clignoter
  const now = lang + d.items.map((x) => x.id).join()
  if (now === shown) return
  shown = now
  $('wall').dataset.n = String(d.items.length)
  $('wall').replaceChildren(...d.items.map((x, i) => cell(x, i === 0)))
}

// ---------- réception en cours ----------

const going = new Map<string, { bytes: number; size: number; device: string }>()
function paintGoing() {
  const all = [...going.values()]
  $('going').classList.toggle('hidden', all.length === 0)
  if (all.length === 0) return
  const pct = Math.min(100, (all.reduce((a, x) => a + x.bytes, 0) / Math.max(1, all.reduce((a, x) => a + x.size, 0))) * 100)
  $('goingText').textContent = t('feed.receiving', { name: devices.get(all[0]!.device) ?? 'Flitdrop' })
  $('goingBar').style.width = pct + '%'
}

let ws: WebSocket | null = null
function listen() {
  if (ws) return
  ws = new WebSocket(`ws://${location.host}/ws/ui`)
  ws.onmessage = (ev) => {
    let m: { type?: string; data?: { id?: string; deviceId?: string; bytes?: number; size?: number } }
    try {
      m = JSON.parse(ev.data as string)
    } catch {
      return
    }
    const d = m.data ?? {}
    if (m.type === 'transfer-progress' && d.id) {
      going.set(d.id, { bytes: d.bytes ?? 0, size: d.size ?? 0, device: d.deviceId ?? '' })
      paintGoing()
    } else if (m.type === 'transfer-done' || m.type === 'transfer-error') {
      // un fichier fini peut porter un autre identifiant : la barre repart au
      // prochain morceau de ceux qui restent
      if (d.id && !going.delete(d.id)) going.clear()
      paintGoing()
      void load()
    } else if (m.type === 'settings-changed' || m.type === 'device-paired') void load()
  }
  ws.onclose = () => {
    ws = null
    going.clear()
    paintGoing()
    if (!document.hidden) setTimeout(wake, 1000)
  }
}
function wake() {
  if (document.hidden) return
  listen()
  void load()
}
document.addEventListener('visibilitychange', () => (document.hidden ? ws?.close() : wake()))

$('folder').onclick = () => void post('/open-folder')
$('app').onclick = () => void post('/host/action', { action: 'openWindow' })
$('menu').onclick = () => void post('/host/action', { action: 'trayMenu' })
addEventListener('keydown', (e) => e.key === 'Escape' && window.close())
wake()
