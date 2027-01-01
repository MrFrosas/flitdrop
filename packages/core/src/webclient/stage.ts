// Mise en scène de la fenêtre du PC : traînées de lumière vers (ou depuis) un
// appareil pendant un transfert, gerbe à l'arrivée, et les sons. Le canevas ne
// dessine que tant qu'il y a quelque chose à voir : au repos, zéro image.

let moving = true
/** Animations réduites (réglage, système, ou ordinateur peu puissant). */
export const calm = () => !moving
export function setMotion(on: boolean) {
  moving = on
}

interface Mote {
  ax: number
  ay: number
  bx: number
  by: number
  /** décalage du point de contrôle : chaque grain a sa courbe */
  cx: number
  cy: number
  t: number
  speed: number
  size: number
  hue: number
}
interface Spark {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  max: number
  size: number
  hue: number
}
interface Wave {
  x: number
  y: number
  t: number
}
export interface Flow {
  from: () => DOMRect | undefined
  to: () => DOMRect | undefined
}

const motes: Mote[] = []
const sparks: Spark[] = []
const waves: Wave[] = []
const flows = new Map<string, Flow>()
// du cyan au blanc, une pointe de rose et d'or : les reflets des objets 3D
// (la nuit) ; de jour, des encres vives : du blanc ne se verrait pas
const NIGHT = ['160,236,255', '255,255,255', '96,190,255', '255,186,232', '255,232,170']
const DAY = ['20,110,255', '23,195,242', '92,80,245', '255,92,166', '255,176,40']
let HUES = DAY
const pick = () => Math.floor(Math.random() ** 1.6 * HUES.length)

let cv: HTMLCanvasElement | null = null
let g: CanvasRenderingContext2D | null = null
let raf = 0
let last = 0
let debt = 0

function begin() {
  if (raf || document.hidden || calm()) return
  cv ??= document.getElementById('fx') as HTMLCanvasElement | null
  g ??= cv?.getContext('2d') ?? null
  if (!cv || !g) return
  HUES = getComputedStyle(document.documentElement).colorScheme === 'dark' ? NIGHT : DAY
  last = performance.now()
  raf = requestAnimationFrame(frame)
}

function emit(f: Flow) {
  const a = f.from()
  const b = f.to()
  if (!a || !b) return
  const ax = a.left + a.width / 2 + (Math.random() - 0.5) * a.width * 0.3
  const ay = a.top + a.height / 2
  const bx = b.left + b.width / 2 + (Math.random() - 0.5) * b.width * 0.34
  const by = b.top + b.height * (0.35 + Math.random() * 0.3)
  motes.push({
    ax, ay, bx, by,
    cx: (ax + bx) / 2 + (Math.random() - 0.5) * 260,
    cy: Math.min(ay, by) + Math.abs(ay - by) * 0.45 + (Math.random() - 0.5) * 90,
    t: 0,
    speed: 1.1 + Math.random() * 0.7,
    size: 1.6 + Math.random() ** 3 * 5,
    hue: pick(),
  })
}

function glow(x: number, y: number, r: number, hue: number, a: number) {
  const q = g!.createRadialGradient(x, y, 0, x, y, r * 3.2)
  q.addColorStop(0, `rgba(${HUES[hue]},${a})`)
  q.addColorStop(0.22, `rgba(${HUES[hue]},${a * 0.5})`)
  q.addColorStop(1, `rgba(${HUES[hue]},0)`)
  g!.fillStyle = q
  g!.fillRect(x - r * 3.2, y - r * 3.2, r * 6.4, r * 6.4)
}

function frame(now: number) {
  raf = 0
  const c = cv!
  const ctx = g!
  const dt = Math.min(0.05, (now - last) / 1000)
  last = now
  const ratio = Math.min(2, devicePixelRatio || 1)
  const w = innerWidth
  const h = innerHeight
  if (c.width !== Math.round(w * ratio) || c.height !== Math.round(h * ratio)) {
    c.width = Math.round(w * ratio)
    c.height = Math.round(h * ratio)
  }
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.globalCompositeOperation = HUES === NIGHT ? 'lighter' : 'source-over'
  if (flows.size > 0) {
    debt += dt * 46
    while (debt >= 1) {
      debt -= 1
      for (const f of flows.values()) if (motes.length < 160) emit(f)
    }
  }
  for (let i = motes.length - 1; i >= 0; i--) {
    const m = motes[i]!
    m.t += dt * m.speed
    if (m.t >= 1) {
      motes.splice(i, 1)
      continue
    }
    const fade = Math.min(1, m.t * 5) * Math.min(1, (1 - m.t) * 4)
    // trois points de la courbe : la traînée
    for (let k = 0; k < 3; k++) {
      const p = Math.max(0, m.t - k * 0.028)
      const e = p * p * (3 - 2 * p)
      const u = 1 - e
      glow(u * u * m.ax + 2 * u * e * m.cx + e * e * m.bx, u * u * m.ay + 2 * u * e * m.cy + e * e * m.by, m.size * (1 - k * 0.25), m.hue, fade * (0.9 - k * 0.3))
    }
  }
  for (let i = sparks.length - 1; i >= 0; i--) {
    const s = sparks[i]!
    s.life += dt
    if (s.life >= s.max) {
      sparks.splice(i, 1)
      continue
    }
    s.vx *= 1 - dt * 2.4
    s.vy = s.vy * (1 - dt * 2.4) + dt * 190
    s.x += s.vx * dt
    s.y += s.vy * dt
    glow(s.x, s.y, s.size, s.hue, (1 - s.life / s.max) ** 1.5)
  }
  for (let i = waves.length - 1; i >= 0; i--) {
    const v = waves[i]!
    v.t += dt / 0.8
    if (v.t >= 1) {
      waves.splice(i, 1)
      continue
    }
    const e = 1 - (1 - v.t) ** 3
    ctx.strokeStyle = `rgba(${HUES[HUES === NIGHT ? 0 : 1]},${0.85 * (1 - v.t)})`
    ctx.lineWidth = 1 + 7 * (1 - v.t)
    ctx.beginPath()
    ctx.ellipse(v.x, v.y, 30 + e * 210, 10 + e * 66, 0, 0, Math.PI * 2)
    ctx.stroke()
  }
  if (flows.size + motes.length + sparks.length + waves.length > 0 && !document.hidden) raf = requestAnimationFrame(frame)
  else ctx.clearRect(0, 0, w, h)
}

/** Transfert en cours : un courant de lumière, jusqu'à `endFlow`. */
export function startFlow(id: string, flow: Flow) {
  if (!flows.has(id)) flows.set(id, flow)
  begin()
}
export function endFlow(id: string) {
  flows.delete(id)
}

/** Une poignée de grains, pour un envoi trop court pour un courant. */
export function puff(flow: Flow, n = 26) {
  if (calm() || document.hidden) return
  for (let i = 0; i < n; i++) {
    emit(flow)
    const m = motes[motes.length - 1]
    if (m) m.t = -Math.random() * 0.3
  }
  begin()
}

/** L'arrivée : onde au sol et gerbe. */
export function burst(r: DOMRect | undefined) {
  if (!r || calm() || document.hidden) return
  const x = r.left + r.width / 2
  const y = r.top + r.height * 0.55
  waves.push({ x, y: r.bottom - 4, t: 0 })
  for (let i = 0; i < 44; i++) {
    const a = Math.random() * Math.PI * 2
    const v = 120 + Math.random() * 420
    sparks.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v * 0.75 - 130, life: 0, max: 0.5 + Math.random() * 0.8, size: 1.2 + Math.random() ** 2 * 3.6, hue: pick() })
  }
  begin()
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    motes.length = sparks.length = waves.length = 0
  } else if (flows.size > 0) begin()
})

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
