// Aperçu d'un fichier reçu, dans sa propre grande fenêtre (Windows, Linux) ou
// par-dessus la page (navigateur). Molette ou pincement : zoom sous la souris.
// Glisser : se déplacer. Double clic : taille réelle, puis ajusté. Flèches :
// fichier suivant. Espace ou Échap : fermer.
import { t as tr, fmtBytes, resolveLang, langFrom, type Lang } from '../i18n.js'
import { applyI18n } from '../i18n-dom.js'
import { fileKind, isMute, isShot } from './files.js'
import { clampPan, fitScale, zoomAt, type Cam } from './zoom.js'

interface Item {
  id: string
  name: string
  size?: number
  ts: string
  device?: string
  dir?: 'in' | 'out'
  view: 'image' | 'thumb' | 'video' | 'audio' | 'pdf' | 'text' | 'none'
  src: string
  canCopy?: boolean
  clip?: boolean
}
const $ = (id: string) => document.getElementById(id)!
const asked = new URLSearchParams(location.search)
const os = asked.get('os') ?? ''
if (os) document.documentElement.dataset.platform = os
const framed = window.parent !== window
document.documentElement.classList.toggle('framed', framed)

let lang: Lang = langFrom(navigator.language)
const t = (key: string, params?: Record<string, string | number>) => tr(lang, key, params)
const post = (route: string, body: object) =>
  fetch('/api/admin' + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

let items: Item[] = []
let at = 0
const stage = $('stage')

function close() {
  if (framed) window.parent.postMessage('flitdrop-viewer-close', location.origin)
  else window.close()
}

// ---------- image : zoom et déplacement ----------

let cam: Cam | null = null
let pic: HTMLImageElement | null = null
const box = () => ({ w: stage.clientWidth, h: stage.clientHeight })
const size = () => ({ w: pic!.naturalWidth, h: pic!.naturalHeight })
const fit = () => fitScale(size(), box())
// 100 % : un point de la photo, un point de l'écran
const real = () => 1 / devicePixelRatio
const zoomed = () => !!cam && cam.z > fit() * 1.01
function place(ease = false) {
  if (!pic || !cam) return
  cam = clampPan(cam, size(), box())
  pic.classList.toggle('ease', ease)
  pic.style.transform = `translate(${cam.x - (size().w * cam.z) / 2}px, ${cam.y - (size().h * cam.z) / 2}px) scale(${cam.z})`
  stage.classList.toggle('big', zoomed())
  $('zoomPct').textContent = Math.round((cam.z / real()) * 100) + ' %'
}
const center = { x: 0, y: 0 }
function zoomTo(z: number, p = center, ease = false) {
  if (!cam) return
  const low = Math.min(fit(), real())
  cam = z <= fit() * 1.005 && z >= fit() * 0.995 ? { z: fit(), x: 0, y: 0 } : zoomAt(cam, Math.max(low, Math.min(Math.max(8 * real(), fit() * 4), z)), p)
  place(ease)
}
const reset = (ease = false) => ((cam = { z: fit(), x: 0, y: 0 }), place(ease))
/** Point de la souris, compté depuis le milieu de la scène. */
function spot(e: MouseEvent) {
  const r = stage.getBoundingClientRect()
  return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }
}
stage.addEventListener(
  'wheel',
  (e) => {
    if (!cam) return
    e.preventDefault()
    wake()
    // pavé tactile : deux doigts déplacent une image agrandie, pincer zoome ;
    // molette : zoom
    const pad = e.deltaMode === 0 && (e.deltaX !== 0 || Math.abs(e.deltaY) < 50)
    if (!e.ctrlKey && pad && zoomed()) {
      cam = { ...cam, x: cam.x - e.deltaX, y: cam.y - e.deltaY }
      return place()
    }
    const step = e.deltaMode === 0 ? e.deltaY : e.deltaY * 33
    zoomTo(cam.z * Math.exp(-step * (e.ctrlKey ? 0.01 : 0.0022)), spot(e))
  },
  { passive: false }
)
const fingers = new Map<number, { x: number; y: number }>()
let moved = false
stage.addEventListener('pointerdown', (e) => {
  if (!cam || e.button !== 0) return
  moved = false
  fingers.set(e.pointerId, spot(e))
  stage.setPointerCapture(e.pointerId)
  stage.classList.add('held')
})
stage.addEventListener('pointermove', (e) => {
  const was = fingers.get(e.pointerId)
  if (!was || !cam) return
  const now = spot(e)
  if (Math.hypot(now.x - was.x, now.y - was.y) > 2) moved = true
  const other = [...fingers].find(([id]) => id !== e.pointerId)?.[1]
  if (other) {
    const mid = { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 }
    const before = Math.hypot(was.x - other.x, was.y - other.y)
    if (before > 0) zoomTo((cam.z * Math.hypot(now.x - other.x, now.y - other.y)) / before, mid)
  } else {
    cam = { ...cam, x: cam.x + now.x - was.x, y: cam.y + now.y - was.y }
    place()
  }
  fingers.set(e.pointerId, now)
})
for (const ev of ['pointerup', 'pointercancel'] as const)
  stage.addEventListener(ev, (e) => {
    fingers.delete(e.pointerId)
    if (fingers.size === 0) stage.classList.remove('held')
  })
stage.addEventListener('dblclick', (e) => {
  if (!cam || moved) return
  if (zoomed()) reset(true)
  else zoomTo(Math.max(real(), fit() * 2.5), spot(e), true)
})
$('zoomIn').onclick = () => cam && zoomTo(cam.z * 1.4, center, true)
$('zoomOut').onclick = () => cam && zoomTo(cam.z / 1.4, center, true)
$('zoomFit').onclick = () => cam && (zoomed() ? reset(true) : zoomTo(real(), center, true))
let wasFit = true
new ResizeObserver(() => {
  if (!cam || !pic) return
  if (wasFit) reset()
  else place()
}).observe(stage)
stage.addEventListener('pointerenter', () => (wasFit = !zoomed()))

// ---------- un fichier ----------

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, set: Partial<HTMLElementTagNameMap[K]>) => Object.assign(document.createElement(tag), set)
function none(i: Item) {
  cam = pic = null
  stage.className = 'vstage'
  $('zoom').classList.add('hidden')
  const card = el('div', { className: 'vnone' })
  card.append(el('img', { src: `/assets/art/f-${fileKind(i.name).cls}.webp`, alt: '' }), el('b', { textContent: i.name }), el('small', { textContent: t('look.none') }))
  stage.replaceChildren(card)
}
const title = (i: Item): string => (i.clip ? t('clip.kind.image') : isShot(i.name) ? t('hist.shot') : isMute(i.name) ? t(fileKind(i.name).cls === 'video' ? 'hist.video' : 'hist.photo') : i.name)

let turn = 0
async function show(n: number) {
  const i = items[n]
  if (!i) return
  at = n
  const mine = ++turn
  cam = pic = null
  // vidéo et son s'arrêtent, le fichier est rendu au système
  stage.replaceChildren()
  stage.className = 'vstage'
  $('zoom').classList.add('hidden')
  $('name').textContent = title(i)
  $('name').title = i.name
  const when = new Date(i.ts).toLocaleDateString(lang, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
  $('sub').textContent = [i.device ? t(i.dir === 'out' ? 'hist.to' : 'hist.from', { name: i.device }) : '', i.size ? fmtBytes(lang, i.size) : '', when].filter(Boolean).join(' · ')
  document.title = title(i)
  $('copy').classList.toggle('hidden', !i.canCopy)
  for (const id of ['reveal', 'open']) $(id).classList.toggle('hidden', !!i.clip)
  $('prev').classList.toggle('hidden', n === 0)
  $('next').classList.toggle('hidden', n === items.length - 1)
  if (i.view === 'image' || i.view === 'thumb') {
    const img = el('img', { className: 'pan', alt: i.name, draggable: false, src: i.src })
    img.onerror = () => mine === turn && none(i)
    await img.decode().catch(() => {})
    if (mine !== turn || img.naturalWidth === 0) return
    pic = img
    stage.classList.add('pic')
    stage.replaceChildren(img)
    $('zoom').classList.remove('hidden')
    wasFit = true
    reset()
    // les voisines, prêtes avant qu'on les demande
    for (const k of [items[n + 1], items[n - 1]]) if (k && (k.view === 'image' || k.view === 'thumb')) new Image().src = k.src
  } else if (i.view === 'video' || i.view === 'audio') stage.append(el(i.view, { src: i.src, controls: true, autoplay: true, onerror: () => mine === turn && none(i) }))
  else if (i.view === 'pdf') stage.append(el('iframe', { src: `${i.src}#navpanes=0`, title: i.name }))
  else if (i.view === 'text') {
    const text = await fetch(i.src).then((r) => (r.ok ? r.text() : null)).catch(() => null)
    if (mine !== turn) return
    if (text === null) none(i)
    else stage.append(el('pre', { textContent: text, tabIndex: 0 }))
  } else none(i)
}

$('prev').onclick = () => void show(at - 1)
$('next').onclick = () => void show(at + 1)
$('close').onclick = close
$('open').onclick = () => void post('/open-received', { id: items[at]!.id }).then(close)
$('reveal').onclick = () => void post('/open-received', { id: items[at]!.id, reveal: true })
$('copy').onclick = async () => {
  const r = await post('/copy-image', { id: items[at]!.id }).catch(() => null)
  if (!r?.ok) return
  $('sub').textContent = t('common.copied')
}

window.addEventListener('keydown', (e) => {
  const on = (e.target as HTMLElement).tagName
  if (e.key === 'Escape' || (e.key === ' ' && !/^(video|audio|button)$/i.test(on))) return e.preventDefault(), close()
  if (e.key === 'ArrowRight' || (e.key === 'ArrowDown' && on !== 'PRE')) return e.preventDefault(), void show(at + 1)
  if (e.key === 'ArrowLeft' || (e.key === 'ArrowUp' && on !== 'PRE')) return e.preventDefault(), void show(at - 1)
  if (!cam) return
  if (e.key === '+' || e.key === '=') e.preventDefault(), zoomTo(cam.z * 1.4, center, true)
  else if (e.key === '-') e.preventDefault(), zoomTo(cam.z / 1.4, center, true)
  else if (e.key === '0') e.preventDefault(), reset(true)
  else if (e.key === '1') zoomTo(real(), center, true)
  else if ((e.ctrlKey || e.metaKey) && e.key === 'c') $('copy').click()
})

let still = 0
function wake() {
  document.body.classList.remove('quiet')
  clearTimeout(still)
  still = window.setTimeout(() => document.body.classList.add('quiet'), 2200)
}
window.addEventListener('pointermove', wake)

async function start() {
  const r = await fetch(`/api/admin/viewer/${encodeURIComponent(asked.get('id') ?? '')}`).catch(() => null)
  if (!r?.ok) return close()
  const d = (await r.json()) as { items: Item[]; index: number; lang: string; theme: string }
  lang = resolveLang(d.lang, langFrom(navigator.language))
  document.documentElement.lang = lang
  if (d.theme !== 'system') document.documentElement.setAttribute('data-theme', d.theme)
  applyI18n(lang)
  for (const b of document.querySelectorAll<HTMLElement>('[aria-label]')) b.title = b.getAttribute('aria-label')!
  items = d.items
  document.body.classList.toggle('one', items.length < 2)
  wake()
  await show(d.index)
}
void start()
