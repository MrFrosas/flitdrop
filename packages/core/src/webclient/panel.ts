// Panneau ouvert par l'icône de la barre : tout ce qui est arrivé, à faire
// défiler, filtrer et regarder sur place. Clic ou barre d'espace : aperçu dans
// le panneau, la vidéo joue. Double clic : ouvre le fichier. Rien ne tourne
// caché ; les images se chargent en arrivant à l'écran.
import { t as tr, tp, fmtBytes, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { fileKind, isMute, isShot } from './files.js'

interface Item { id: string; name: string; ts: string; size: number; device?: string; media: boolean; view: string; src: string }
interface Panel {
  lang: string
  theme: string
  devices: { id: string; name: string }[]
  items: Item[]
  pro: { plan: string; used?: number; limit?: number; trialDaysLeft?: number }
}

const $ = (id: string) => document.getElementById(id)!
let lang: Lang = langFrom(navigator.language)
const t = (key: string, params?: Record<string, string | number>) => tr(lang, key, params)
const post = (route: string, body: object = {}) =>
  fetch('/api/admin' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const isVideo = (it: Item) => fileKind(it.name).cls === 'video'
const shownName = (name: string) =>
  isShot(name) ? t('hist.shot') : isMute(name) ? t(fileKind(name).cls === 'video' ? 'hist.video' : 'hist.photo') : name
const ICON = {
  folder: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.500 5.500A1.500 1.500 0 0 1 4 4h3.600l1.800 2H16a1.500 1.500 0 0 1 1.500 1.500v7A1.500 1.500 0 0 1 16 16H4a1.500 1.500 0 0 1-1.500-1.500z" fill="none" stroke="currentColor" stroke-width="1.600" stroke-linejoin="round"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.500 6.300v11.400a.8.8 0 0 0 1.200.7l9.300-5.700a.8.8 0 0 0 0-1.400L9.700 5.600a.8.8 0 0 0-1.200.7z" fill="currentColor"/></svg>',
  grid: '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.600" aria-hidden="true"><rect x="3" y="3.500" width="8" height="6" rx="1.800"/><rect x="13.500" y="3.500" width="3.500" height="6" rx="1.500"/><rect x="3" y="12" width="3.500" height="5" rx="1.500"/><rect x="9" y="12" width="8" height="5" rx="1.800"/></svg>',
  list: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.500 5h9M7.500 10h9M7.500 15h9" fill="none" stroke="currentColor" stroke-width="1.700" stroke-linecap="round"/><path d="M3.700 5h.01M3.700 10h.01M3.700 15h.01" fill="none" stroke="currentColor" stroke-width="2.400" stroke-linecap="round"/></svg>',
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

// ---------- filtres et présentation ----------

const FILTERS = ['all', 'photos', 'videos', 'files'] as const
type Filter = (typeof FILTERS)[number]
let filter: Filter = 'all'
let look: 'grid' | 'list' = localStorage.getItem('panel.look') === 'list' ? 'list' : 'grid'
const fits = (it: Item) => filter === 'all' || (filter === 'videos' ? isVideo(it) : filter === 'photos' ? it.media && !isVideo(it) : !it.media)

// forme des photos, partagée avec la galerie de la grande fenêtre : rien ne saute
const ratios = new Map<string, number>()
try {
  for (const [k, v] of JSON.parse(localStorage.getItem('photo.ratios') ?? '[]') as [string, number][]) if (v > 0.1 && v < 10) ratios.set(k, v)
} catch {
  // jamais bloquant
}
let ratiosLater = 0
function learn(id: string, v: number) {
  ratios.set(id, Math.round(v * 1000) / 1000)
  clearTimeout(ratiosLater)
  ratiosLater = window.setTimeout(() => localStorage.setItem('photo.ratios', JSON.stringify([...ratios].slice(-600))), 500)
}

// ---------- un fichier ----------

const time = (it: Item) => new Date(it.ts).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
const facts = (it: Item) => [it.device, fmtBytes(lang, it.size), time(it)].filter(Boolean).join(' · ')
const icon = (it: Item) => {
  const i = el('img', 'ic')
  i.alt = ''
  i.src = `/assets/art/f-${fileKind(it.name).cls}.webp`
  return i
}
const playMark = () => {
  const p = el('span', 'play')
  p.innerHTML = ICON.play
  return p
}

function entry(it: Item): HTMLLIElement {
  const li = el('li')
  li.dataset.id = it.id
  li.onpointerenter = () => mark(li)
  const b = el('button', look === 'grid' ? 'tile' : 'row')
  b.type = 'button'
  b.title = [it.name, facts(it)].join('\n')
  b.setAttribute('aria-label', `${shownName(it.name)}, ${facts(it)}`)
  b.onclick = () => void peek(it)
  const thumb = el('img')
  thumb.alt = ''
  thumb.loading = 'lazy'
  thumb.decoding = 'async'
  const src = `/api/admin/thumb/${encodeURIComponent(it.id)}?s=480`
  if (look === 'grid') {
    const card = () => {
      li.className = 'note'
      b.replaceChildren(icon(it), el('b', '', shownName(it.name)))
    }
    if (it.media) {
      li.className = 'shot'
      const shape = (v: number) => li.style.setProperty('--r', String(Math.max(0.56, Math.min(2.6, v))))
      const known = ratios.get(it.id)
      shape(known ?? (isVideo(it) ? 16 / 9 : 3 / 4))
      thumb.onload = () => {
        if (known !== undefined || !thumb.naturalHeight) return
        const v = thumb.naturalWidth / thumb.naturalHeight
        learn(it.id, v)
        shape(v)
      }
      thumb.onerror = card
      thumb.src = src
      b.append(thumb)
      if (isVideo(it)) b.append(playMark())
    } else card()
  } else {
    const ph = el('span', 'ph')
    if (it.media) {
      thumb.onerror = () => ph.replaceChildren(icon(it))
      thumb.src = src
      ph.append(thumb)
      if (isVideo(it)) ph.append(playMark())
    } else ph.append(icon(it))
    const p = el('p')
    p.append(el('b', '', shownName(it.name)), el('small', '', facts(it)))
    b.append(ph, p)
  }
  const reveal = el('button', 'hbtn icon reveal')
  reveal.type = 'button'
  reveal.title = t('file.reveal')
  reveal.setAttribute('aria-label', t('file.reveal'))
  reveal.innerHTML = ICON.folder
  reveal.onclick = () => void openFile(it, true)
  li.append(b, reveal)
  return li
}
async function openFile(it: Item, reveal = false) {
  // fichier déplacé entre-temps : la liste se remet à jour
  if ((await post('/open-received', { id: it.id, reveal })).ok) return
  shut()
  void load()
}

// ---------- la liste ----------

let data: Panel | null = null
let shown: Item[] = []
let done = 0
const STEP = 40
function dayOf(ts: string): string {
  const d = new Date(ts)
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000)
  return days <= 0 ? t('hist.today') : days === 1 ? t('hist.yesterday') : d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' })
}
/** Ajoute la suite quand on arrive en bas : jamais tout d'un coup. */
function more() {
  const box = $('list')
  for (const it of shown.slice(done, done + STEP)) {
    const day = dayOf(it.ts)
    let ul = box.lastElementChild as HTMLElement | null
    if (!ul || ul.dataset.day !== day) {
      ul = el('ul', look === 'grid' ? 'wall' : 'rows')
      ul.dataset.day = day
      box.append(el('h3', 'day', day), ul)
    }
    ul.append(entry(it))
  }
  done += STEP
}
$('list').addEventListener('scroll', () => {
  const b = $('list')
  if (done < shown.length && b.scrollTop + b.clientHeight > b.scrollHeight - 500) more()
}, { passive: true })

function paint(keep = false) {
  if (!data) return
  const all = data.items
  const box = $('list')
  const top = keep ? box.scrollTop : 0
  const was = keep ? done : 0
  shown = all.filter(fits)
  done = 0
  box.replaceChildren()
  do more()
  while (done < was && done < shown.length)
  box.scrollTop = top

  const none = shown.length === 0
  const alone = all.length === 0 && data.devices.length === 0
  $('noneTitle').textContent = t(alone ? 'home.emptyTitle' : all.length ? 'hist.noMatch' : 'panel.empty')
  $('noneBody').textContent = all.length ? '' : t(alone ? 'home.emptyBody' : 'panel.emptyBody')
  $('none').classList.toggle('hidden', !none)
  box.classList.toggle('hidden', none)

  $('chips').classList.toggle('hidden', all.length === 0)
  $('looks').classList.toggle('hidden', all.length === 0)
  $('chips').replaceChildren(
    ...FILTERS.map((f) => {
      const b = el('button', 'chip' + (f === filter ? ' on' : ''), t('panel.f.' + f))
      b.type = 'button'
      b.setAttribute('role', 'radio')
      b.setAttribute('aria-checked', String(f === filter))
      b.onclick = () => {
        filter = f
        paint()
      }
      return b
    })
  )
  $('looks').replaceChildren(
    ...(['grid', 'list'] as const).map((k) => {
      const b = el('button', 'hbtn icon')
      b.type = 'button'
      b.innerHTML = ICON[k]
      b.title = t(k === 'grid' ? 'hist.asGrid' : 'hist.asList')
      b.setAttribute('aria-label', b.title)
      b.setAttribute('aria-pressed', String(k === look))
      b.onclick = () => {
        look = k
        localStorage.setItem('panel.look', k)
        paint()
      }
      return b
    })
  )
}

let seen = ''
async function load() {
  const r = await fetch('/api/admin/panel').catch(() => null)
  if (!r?.ok) return
  data = (await r.json()) as Panel
  lang = resolveLang(data.lang, langFrom(navigator.language))
  if (data.theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', data.theme)
  applyI18n(lang)
  for (const b of document.querySelectorAll<HTMLElement>('[data-i18n-aria]')) b.title = b.getAttribute('aria-label') ?? ''
  devices = new Map(data.devices.map((x) => [x.id, x.name]))

  const { plan, used = 0, limit = 10, trialDaysLeft = 0 } = data.pro
  $('pro').classList.toggle('hidden', plan !== 'free' && plan !== 'trial')
  $('proText').textContent = plan === 'trial' ? tp(lang, 'panel.trial', trialDaysLeft) : t('panel.free', { used: Math.min(used, limit), limit })
  $('proGo').textContent = t('panel.pro')

  // rien de neuf : les images restent en place, sans clignoter
  const now = lang + new Date().toDateString() + data.items.map((x) => x.id).join()
  if (now === seen) return
  const first = seen === ''
  seen = now
  paint(!first)
}

// ---------- au clavier : la sélection suit la souris et les flèches ----------

let at: HTMLElement | null = null
function mark(li: HTMLElement | null, scroll = false) {
  at?.classList.remove('at')
  at = li
  at?.classList.add('at')
  if (scroll) at?.scrollIntoView({ block: 'nearest' })
}
const byId = (id: string | undefined) => shown.find((x) => x.id === id)
function step(dx: number, dy: number) {
  const all = [...document.querySelectorAll<HTMLElement>('#list li')]
  if (!at?.isConnected) return mark(all[0] ?? null, true)
  if (look === 'list' || dx) return mark(all[all.indexOf(at) + (dx || dy)] ?? at, true)
  // grille : la tuile la plus proche dans la rangée d'au-dessus ou d'en dessous
  const c = at.getBoundingClientRect()
  const mid = c.left + c.width / 2
  let best: HTMLElement | null = null
  let score = Infinity
  for (const li of all) {
    const r = li.getBoundingClientRect()
    const gap = (r.top - c.top) * dy
    if (gap < 20) continue
    const s = gap * 4 + Math.abs(r.left + r.width / 2 - mid)
    if (s < score) (score = s), (best = li)
  }
  if (best) mark(best, true)
}

// ---------- aperçu dans le panneau ----------

let peeked: Item | null = null
let turn = 0
function shut() {
  turn++
  peeked = null
  // la vidéo s'arrête, le fichier est rendu au système
  $('stage').replaceChildren()
  $('peek').classList.add('hidden')
}
async function peek(it: Item) {
  const mine = ++turn
  peeked = it
  const n = shown.indexOf(it)
  $('peekName').textContent = shownName(it.name)
  $('peekName').title = it.name
  $('peekSub').textContent = facts(it)
  ;($('prev') as HTMLButtonElement).disabled = n <= 0
  ;($('next') as HTMLButtonElement).disabled = n < 0 || n >= shown.length - 1
  $('peek').classList.remove('hidden')
  const stage = $('stage')
  const none = () => {
    if (mine !== turn) return
    const card = el('div', 'card')
    card.append(icon(it), el('span', '', t('look.none')))
    stage.replaceChildren(card)
  }
  stage.replaceChildren()
  if (it.view === 'image' || it.view === 'thumb') {
    const i = el('img', 'pic')
    i.alt = it.name
    i.onerror = none
    i.src = it.src
    stage.append(i)
  } else if (it.view === 'video' || it.view === 'audio') {
    const v = el(it.view)
    v.controls = true
    v.autoplay = true
    v.onerror = none
    // debout : toute la hauteur, sans bandes noires sur les côtés
    if (v instanceof HTMLVideoElement) v.onloadedmetadata = () => v.classList.toggle('tall', v.videoWidth * stage.clientHeight < v.videoHeight * stage.clientWidth)
    v.src = it.src
    if (it.view === 'audio') {
      const card = el('div', 'card')
      card.append(icon(it))
      card.style.width = '100%'
      card.append(v)
      stage.append(card)
    } else stage.append(v)
  } else if (it.view === 'pdf') {
    const f = el('iframe')
    f.title = it.name
    f.src = `${it.src}#navpanes=0&toolbar=0`
    stage.append(f)
  } else if (it.view === 'text') {
    const text = await fetch(it.src).then((r) => (r.ok ? r.text() : null)).catch(() => null)
    if (mine !== turn) return
    if (text === null) none()
    else stage.append(el('pre', '', text))
  } else none()
  const li = document.querySelector<HTMLElement>(`#list li[data-id="${CSS.escape(it.id)}"]`)
  if (li) mark(li, true)
}
function hop(by: number) {
  if (!peeked) return
  const n = shown.indexOf(peeked) + by
  if (n >= done && done < shown.length) more()
  if (shown[n]) void peek(shown[n]!)
}
$('peekBack').onclick = shut
$('prev').onclick = () => hop(-1)
$('next').onclick = () => hop(1)
$('peekOpen').onclick = () => peeked && void openFile(peeked)
$('peekFolder').onclick = () => peeked && void openFile(peeked, true)
$('peekBig').onclick = () => {
  if (!peeked) return
  void post('/preview', { id: peeked.id, big: true })
  shut()
}

let devices = new Map<string, string>()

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
document.addEventListener('visibilitychange', () => (document.hidden ? (shut(), ws?.close()) : wake()))

$('folder').onclick = () => void post('/open-folder')
$('app').onclick = () => void post('/host/action', { action: 'openWindow' })
$('menu').onclick = () => void post('/host/action', { action: 'trayMenu' })
// un clic pour payer : la grande fenêtre attend le paiement, la page s'ouvre
$('pro').onclick = async () => {
  await post('/host/action', { action: 'openWindow' })
  void post('/pro/checkout', { where: 'settings' })
}
addEventListener('keydown', (e) => {
  const on = (e.target as HTMLElement).tagName
  if (e.key === 'Escape') return e.preventDefault(), peeked ? shut() : window.close()
  if (e.key === ' ') {
    // la barre d'espace regarde le fichier sous la souris, et referme
    if (/^(VIDEO|AUDIO)$/.test(on)) return
    e.preventDefault()
    if (e.repeat) return
    const it = byId(at?.dataset.id)
    return void (peeked ? shut() : it && peek(it))
  }
  const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
  const dy = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
  if (dx || dy) {
    if (/^(VIDEO|AUDIO|PRE)$/.test(on)) return
    e.preventDefault()
    if (peeked) hop(dx || dy)
    else step(dx, dy)
  } else if (e.key === 'Enter' && peeked && on !== 'BUTTON') void openFile(peeked)
})
// la barre d'espace relâchée sur un bouton le presserait
addEventListener('keyup', (e) => e.key === ' ' && e.preventDefault())
wake()
