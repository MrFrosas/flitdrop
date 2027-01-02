// Petites cartes de l'accueil : une astuce (une par jour au plus, jamais deux
// fois la même) ou un mot de l'équipe (flitdrop.com/news.json : nouveautés,
// bonne année, offre). Un seul réglage coupe les deux. La demande ne porte
// aucun identifiant, et rien n'est lu si le réglage est coupé.
import { compareSemver } from './host.js'

export const NEWS_URL = 'https://flitdrop.com/news.json'
const NEWS_EVERY_MS = 12 * 3600_000
const NEWS_MAX = 64 * 1024

/** Astuces, dans l'ordre où elles servent. */
export const TIPS = ['panel', 'peek', 'menu', 'clip', 'find', 'folder'] as const
export type Tip = (typeof TIPS)[number]

export type NewsDo = 'feedback' | 'pro' | 'link'
export interface News {
  id: string
  title: string
  body: string
  label?: string
  do?: NewsDo
  url?: string
}
export interface NewsContext {
  lang: 'en' | 'fr' | 'de'
  version: string
  plan: string
  installedAt: string
  platform: string
  seen: string[]
  now: number
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
/** Adresse permise derrière un bouton : notre site ou notre page GitHub. */
export const newsLink = (v: unknown): string => {
  const url = str(v, 300)
  return /^https:\/\/(flitdrop\.com\/|github\.com\/MrFrosas\/flitdrop(\/|$))[^\s]*$/.test(url) ? url : ''
}

/** Le mot à montrer à cette personne, ou null. Une entrée mal écrite est sautée. */
export function pickNews(raw: unknown, c: NewsContext): News | null {
  const list = (raw as { news?: unknown } | null)?.news
  if (!Array.isArray(list)) return null
  for (const x of list.slice(0, 30)) {
    const n = (x ?? {}) as Record<string, unknown>
    const id = str(n.id, 40)
    if (!/^[a-z0-9-]{3,40}$/.test(id) || c.seen.includes(id)) continue
    const from = Date.parse(str(n.from, 30))
    const until = Date.parse(str(n.until, 30))
    // toujours une fin : une nouvelle oubliée ne reste pas pour toujours
    if (!(from <= c.now && c.now < until)) continue
    if (n.plan !== undefined && n.plan !== c.plan) continue
    if (n.platform !== undefined && n.platform !== c.platform) continue
    if (str(n.minVersion, 16) && compareSemver(c.version, str(n.minVersion, 16)) < 0) continue
    // « nouveau look » ne dit rien à qui vient d'arriver
    if (n.before !== undefined && !(Date.parse(c.installedAt) < Date.parse(str(n.before, 30)))) continue
    const said = ((n.text as Record<string, unknown>)?.[c.lang] ?? (n.text as Record<string, unknown>)?.en ?? {}) as Record<string, unknown>
    const title = str(said.title, 80)
    const body = str(said.body, 220)
    if (!title) continue
    const label = str(said.label, 30)
    const act = n.do === 'feedback' || n.do === 'pro' ? n.do : n.do === 'link' && newsLink(n.url) ? 'link' : undefined
    // une offre Pro n'a aucun sens pour qui l'a déjà
    if (act === 'pro' && c.plan !== 'free' && c.plan !== 'trial') continue
    return { id, title, body, ...(label && act ? { label, do: act, ...(act === 'link' ? { url: newsLink(n.url) } : {}) } : {}) }
  }
  return null
}

/** Jour local, AAAA-MM-JJ. */
export const dayKey = (now: number): string => {
  const d = new Date(now)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
/** L'astuce suivante : la première pas encore vue et utile ici. */
export function pickTip(seen: string[], can: Partial<Record<Tip, boolean>>): Tip | null {
  return TIPS.find((x) => can[x] && !seen.includes('tip-' + x)) ?? null
}

/** Lit les nouvelles deux fois par jour au plus, seulement quand on regarde
 *  Flitdrop. Hors ligne : rien, sans erreur. */
export class NewsFeed {
  raw: unknown = null
  /** la première lecture a répondu (ou échoué) : avant, on ne sait pas encore */
  ready = false
  private at = -Infinity
  constructor(
    private url: string,
    private changed: () => void,
    private get: typeof fetch = fetch
  ) {}
  async poll(now = Date.now()): Promise<void> {
    if (now - this.at < NEWS_EVERY_MS) return
    this.at = now
    try {
      const r = await this.get(this.url, { signal: AbortSignal.timeout(8000), redirect: 'error', credentials: 'omit' })
      if (!r.ok) return
      const text = await r.text()
      if (text.length > NEWS_MAX) return
      this.raw = JSON.parse(text)
    } catch {
      // hors ligne, ou fichier illisible : prochain essai plus tard
    } finally {
      this.ready = true
      this.changed()
    }
  }
}
