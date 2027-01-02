// Mise en scène de la fenêtre du PC : le fichier lui-même voyage entre la
// fenêtre et l'appareil, et les sons. Ni traînée ni étincelle : on voit ce qui
// part et où ça va. Au repos, rien ne tourne.

let moving = true
/** Animations réduites (réglage, système, ou ordinateur peu puissant). */
export const calm = () => !moving
export function setMotion(on: boolean) {
  moving = on
}

const SIZE = 76
const mid = (r: DOMRect) => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 })

/** Un objet va de `from` à `to`, puis `done` (toujours appelé). Il part petit,
 *  se montre en route et se range à la taille de sa place, toujours droit. */
export function fly(img: HTMLImageElement, from: DOMRect | undefined, to: DOMRect | undefined, endSize: number, delay: number, done?: () => void) {
  const layer = document.getElementById('fx')
  if (!from || !to || !layer || calm() || document.hidden) return void done?.()
  const a = mid(from)
  const b = mid(to)
  // l'horizontale et la verticale n'avancent pas au même rythme : la courbe
  // vient de là, sans trajet à dessiner
  const box = document.createElement('span')
  box.className = 'fly'
  img.alt = ''
  img.draggable = false
  box.append(img)
  layer.append(box)
  const time = { duration: 620 + Math.min(260, Math.hypot(b.x - a.x, b.y - a.y) * 0.35), delay, fill: 'both' as const }
  const end = endSize / SIZE
  box.animate([{ transform: `translateX(${a.x}px)` }, { transform: `translateX(${b.x}px)` }], { ...time, easing: 'cubic-bezier(0.45, 0, 0.2, 1)' })
  const trip = img.animate(
    [
      { transform: `translateY(${a.y}px) scale(0.3)`, opacity: 0, easing: 'cubic-bezier(0.3, 0, 0.5, 1)' },
      { transform: `translateY(${a.y + (b.y - a.y) * 0.14}px) scale(1)`, opacity: 1, offset: 0.26, easing: 'cubic-bezier(0.5, 0, 0.15, 1)' },
      { transform: `translateY(${b.y}px) scale(${end})`, opacity: 1 },
    ],
    time,
  )
  const over = () => {
    box.remove()
    done?.()
  }
  trip.finished.then(over, over)
}

// ---------- sons ----------

export type Sound = 'send' | 'receive' | 'linked' | 'copy' | 'tick' | 'hover' | 'fail'
let audio: AudioContext | null = null
const buffers = new Map<Sound, Promise<AudioBuffer | null>>()
const played = new Map<Sound, number>()
let soundsOn = true
let clicksOn = false
let sleep: ReturnType<typeof setTimeout> | undefined

export function setSounds(on: boolean, clicks: boolean) {
  soundsOn = on
  clicksOn = clicks
}

/** Fenêtre cachée : silence (la notification du système a déjà son son). Un
 *  lot de photos ne sonne pas vingt fois. */
export async function play(name: Sound) {
  if (document.hidden || !(name === 'tick' || name === 'hover' ? clicksOn : soundsOn)) return
  const now = performance.now()
  const gap = name === 'receive' || name === 'send' || name === 'fail' ? 1500 : 60
  if (now - (played.get(name) ?? -1e9) < gap) return
  played.set(name, now)
  try {
    audio ??= new AudioContext({ latencyHint: 'interactive' })
    const ctx = audio
    if (!buffers.has(name))
      buffers.set(name, fetch(`/assets/sounds/${name}.ogg`).then((r) => r.arrayBuffer()).then((b) => ctx.decodeAudioData(b)).catch(() => null))
    const buf = await buffers.get(name)!
    if (!buf) return
    if (ctx.state === 'suspended') await ctx.resume()
    const src = ctx.createBufferSource()
    src.buffer = buf
    src.connect(ctx.destination)
    src.start()
    // sortie audio rendue au système quand plus rien ne joue (batterie)
    clearTimeout(sleep)
    sleep = setTimeout(() => void ctx.suspend(), 4000)
  } catch {
    // pas de sortie audio : tant pis
  }
}
