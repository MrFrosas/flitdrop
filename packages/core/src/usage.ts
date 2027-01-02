// Ce qui sert vraiment dans Flitdrop, et sur quels ordinateurs : des comptes,
// gardés ici toute la journée et envoyés en UN seul événement le lendemain
// (`usage_day`), seulement après un « oui » explicite (niveau détaillé). Une
// requête par jour au lieu d'une par clic. Jamais de contenu, de nom, de texte
// cherché ni de chemin ; le matériel n'est donné qu'en tranches larges.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Props } from './telemetry.js'

/** Gestes comptés. Liste fermée, la même dans telemetry-worker/worker.js. */
export const USED = [
  'view_home', 'view_activity', 'view_clip', 'view_settings',
  'send_button', 'send_drop', 'send_paste', 'send_clipboard', 'send_menu',
  'device_add', 'device_open',
  'preview', 'open_file', 'reveal_file', 'show_grid', 'show_list', 'filter',
  'search', 'search_closest', 'search_empty',
  'clip_copy', 'clip_send', 'clip_open', 'clip_synced', 'clip_undo',
  'folder_open', 'folder_change', 'help_seen', 'notif_click', 'panel_open', 'tip_go', 'tip_ok', 'news_go', 'news_ok',
] as const
/** Durées (la pire de la journée) et mesures. */
export const MEASURED = ['start_ms', 'page_ms', 'search_ms', 'memory_mb', 'clip_items'] as const
export const MACHINE = ['ram_gb', 'cores', 'disk_free_gb', 'os_major', 'screen'] as const

export type Use = (typeof USED)[number]
export type Measure = (typeof MEASURED)[number]
const USES = new Set<string>(USED)
const MEASURES = new Set<string>(MEASURED)

/** Arrondi à la tranche du dessous : 13,7 Go de mémoire donnent 8. */
export const step = (n: number, steps: readonly number[]): number => steps.reduce((a, s) => (n >= s ? s : a), 0)

export function machine(diskFree: number | null): Props {
  const gb = 1024 ** 3
  return {
    // une barrette de 8 Go en annonce 7,8
    ram_gb: step(os.totalmem() / gb + 0.6, [2, 4, 6, 8, 12, 16, 24, 32, 64]),
    cores: step(os.cpus().length, [1, 2, 4, 6, 8, 12, 16, 24]),
    ...(diskFree === null ? {} : { disk_free_gb: step(diskFree / gb, [1, 5, 20, 50, 100, 250, 500, 1000]) }),
    // Windows 10 et 11 ont le même numéro majeur : la construction tranche
    os_major: process.platform === 'win32' ? (Number(os.release().split('.')[2]) >= 22000 ? '11' : '10') : os.release().split('.')[0]!,
  }
}

interface Kept {
  day: string
  n: Record<string, number>
  m: Record<string, number>
  screen?: string
}

export class Usage {
  private kept: Kept
  private file: string
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(home: string, private today: () => string) {
    this.file = path.join(home, 'usage.json')
    this.kept = { day: today(), n: {}, m: {} }
    try {
      const k = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Kept
      if (typeof k.day === 'string' && k.n && k.m) this.kept = { day: k.day.slice(0, 10), n: pick(k.n, USES), m: pick(k.m, MEASURES), ...(typeof k.screen === 'string' ? { screen: k.screen.slice(0, 12) } : {}) }
    } catch {
      // premier jour
    }
  }

  use(what: string, times = 1): void {
    if (!USES.has(what) || !(times > 0)) return
    this.kept.n[what] = Math.min(9999, (this.kept.n[what] ?? 0) + Math.min(100, Math.round(times)))
    this.save()
  }

  measure(what: string, value: number): void {
    if (!MEASURES.has(what) || !Number.isFinite(value) || value < 0) return
    this.kept.m[what] = Math.max(this.kept.m[what] ?? 0, Math.min(1_000_000, Math.round(value)))
    this.save()
  }

  /** Taille de la fenêtre, en tranches. */
  screen(w: number, h: number): void {
    if (w > 0 && h > 0) this.kept.screen = `${step(w, [1024, 1280, 1440, 1920, 2560, 3840])}x${step(h, [720, 900, 1080, 1440, 2160])}`
  }

  /** La journée finie, à envoyer ; null s'il n'y a rien ou si elle dure encore. */
  done(): Props | null {
    if (this.kept.day === this.today()) return null
    if (Object.keys(this.kept.n).length === 0) return (this.clear(), null)
    return { ...this.kept.n, ...this.kept.m, ...(this.kept.screen ? { screen: this.kept.screen } : {}) }
  }

  clear(): void {
    this.kept = { day: this.today(), n: {}, m: {} }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    try {
      fs.rmSync(this.file, { force: true })
    } catch {
      // non critique
    }
  }

  private save(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      fs.writeFile(this.file, JSON.stringify(this.kept), { mode: 0o600 }, () => {})
    }, 5000)
    this.timer.unref?.()
  }
}

function pick(o: Record<string, unknown>, keys: Set<string>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(o)) if (keys.has(k) && typeof v === 'number' && Number.isFinite(v)) out[k] = v
  return out
}
