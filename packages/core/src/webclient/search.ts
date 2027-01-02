// Recherche dans l'historique : un seul champ pour les fichiers, les textes, les
// liens, les vidéos YouTube et ce qui a été copié. Chaque mot tapé doit trouver
// un sens : un morceau du nom ou du texte, une sorte (« photo », « code »), un
// moment (« hier », « lundi », « décembre »), un appareil, ou un sens (« reçu »).
// Les accents, la casse et une petite faute de frappe ne comptent pas. Tout se
// passe sur l'ordinateur, sans rien télécharger. Sans DOM : testable tel quel.

export type Sort = 'photo' | 'video' | 'sound' | 'doc' | 'pdf' | 'sheet' | 'archive' | 'app' | 'link' | 'youtube' | 'code' | 'text' | 'email' | 'color'

export interface Doc {
  /** Ce qui se lit : nom du fichier, texte, adresse, titre de la vidéo. */
  text: string
  device?: string
  sorts: readonly Sort[]
  dir?: 'in' | 'out'
  ts: string
}

/** Minuscules, sans accents. */
export const plain = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()

// mots français, anglais et allemands ensemble : on cherche souvent dans une
// autre langue que celle de l'app
const SORTS: Record<Sort, string> = {
  photo: 'photo photos image images picture pictures pic pics foto fotos bild bilder capture captures screenshot screenshots bildschirmfoto',
  video: 'video videos film films movie movies',
  sound: 'audio son sons sound sounds musique music musik vocal memo ton',
  doc: 'document documents doc docs dokument dokumente',
  pdf: 'pdf pdfs',
  sheet: 'tableau tableaux spreadsheet spreadsheets excel tabelle tabellen',
  archive: 'zip archive archives archiv',
  app: 'programme programmes program programs app apps programm',
  link: 'lien liens link links url urls site sites adresse web',
  youtube: 'youtube yt',
  code: 'code codes script',
  text: 'texte textes text texts note notes message messages nachricht',
  email: 'email emails mail mails e-mail courriel',
  color: 'couleur couleurs color colors colour farbe farben',
}
const SORT_OF = new Map<string, Sort>(Object.entries(SORTS).flatMap(([k, v]) => v.split(' ').map((w) => [w, k as Sort] as const)))
const IN = new Set('recu recus recue recues received empfangen'.split(' '))
const OUT = new Set('envoye envoyes envoyee envoyees sent gesendet'.split(' '))
const SKIP = new Set('de du des d la le les l un une et a au aux sur dans mon ma mes the of from on in my and an von vom der die das den dem ein eine und im am mit'.split(' '))

const DAY = 86_400_000
const startOfDay = (ms: number, back = 0) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime()
}

/** Noms des mois (0 à 11) et des jours (0 : dimanche), dans les trois langues. */
function calendar(what: 'month' | 'weekday'): Map<string, number> {
  const out = new Map<string, number>()
  for (const l of ['fr', 'en', 'de'])
    for (let i = 0; i < (what === 'month' ? 12 : 7); i++)
      // le 4 janvier 2026 est un dimanche
      out.set(plain(new Date(2026, what === 'month' ? i : 0, what === 'month' ? 15 : 4 + i).toLocaleDateString(l, { [what]: 'long' })), i)
  return out
}
let months: Map<string, number> | undefined
let weekdays: Map<string, number> | undefined

/** Le moment que dit un mot, ou null si ce n'en est pas un. */
function momentOf(w: string, now: number): ((ts: number) => boolean) | null {
  if (/^(aujourd|aujourdhui|today|heute)$/.test(w)) return (x) => x >= startOfDay(now)
  if (/^(hier|yesterday|gestern)$/.test(w)) return (x) => x >= startOfDay(now, 1) && x < startOfDay(now)
  if (/^(semaine|week|woche)$/.test(w)) return (x) => x >= startOfDay(now, 7)
  if (/^(mois|month|monat)$/.test(w)) return (x) => x >= startOfDay(now, 31)
  months ??= calendar('month')
  weekdays ??= calendar('weekday')
  const m = months.get(w)
  if (m !== undefined) return (x) => new Date(x).getMonth() === m
  const d = weekdays.get(w)
  // « lundi » : celui de la semaine écoulée, pas tous les lundis
  if (d !== undefined) return (x) => new Date(x).getDay() === d && x >= startOfDay(now) - 7 * DAY
  if (/^20\d\d$/.test(w)) return (x) => new Date(x).getFullYear() === Number(w)
  return null
}

/** Une lettre de trop, en moins, changée, ou deux lettres inversées. */
export function near(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const [ra, rb] = [a.slice(i), b.slice(i)]
  if (ra.length === rb.length) return ra.slice(1) === rb.slice(1) || (ra[0] === rb[1] && ra[1] === rb[0] && ra.slice(2) === rb.slice(2))
  return ra.length > rb.length ? ra.slice(1) === rb : ra === rb.slice(1)
}

const words = (s: string): string[] => s.split(/[^\p{L}\p{N}#]+/u).filter(Boolean)

// un texte copié peut faire 1 Mo : on cherche dans son début
const MAX = 20_000
const MAX_WORDS = 400

interface Ready {
  hay: string
  words?: string[]
}
const ready = new WeakMap<Doc, Ready>()

/** Prépare une recherche ; null si rien n'est demandé. */
export function query(q: string, now = Date.now()): ((d: Doc) => boolean) | null {
  // « aujourd'hui » et « l'iPhone » : l'apostrophe sépare
  const asked = words(plain(q.slice(0, 200)).replace(/aujourd['’]hui/g, 'aujourdhui'))
  const wanted = asked.filter((w) => !SKIP.has(w))
  // rien que des petits mots (« le ») : on les cherche quand même
  const list = (wanted.length > 0 ? wanted : asked).map((w) => ({ w, sort: SORT_OF.get(w), dir: IN.has(w) ? 'in' : OUT.has(w) ? 'out' : undefined, when: momentOf(w, now) }))
  if (list.length === 0) return null
  return (d) => {
    let r = ready.get(d)
    if (!r) ready.set(d, (r = { hay: plain(`${d.text.slice(0, MAX)} ${d.device ?? ''}`) }))
    const { hay } = r
    const ts = Date.parse(d.ts)
    return list.every((k) => {
      if (hay.includes(k.w)) return true
      if (k.sort && d.sorts.includes(k.sort)) return true
      if (k.dir && d.dir === k.dir) return true
      if (k.when?.(ts)) return true
      // faute de frappe : seulement sur un vrai mot, et s'il ne veut rien dire d'autre
      if (k.w.length < 5 || k.sort || k.dir || k.when) return false
      r.words ??= words(hay).slice(0, MAX_WORDS)
      return r.words.some((x) => near(k.w, x) || (x.length > k.w.length && near(k.w, x.slice(0, k.w.length))))
    })
  }
}

/** Du code, même sur une ligne ? Seulement des signes qu'une phrase n'a pas :
 *  des parenthèses ou un « ; » ne suffisent pas. Pour un texte court (2 Ko). */
export const looksLikeCode = (s: string): boolean =>
  /=>|<\/\w+>|\w\([^()\n]*\)\s*[;{]|\{[^{}]*[:;=][^{}]*\}/.test(s) ||
  /^\s*(?:(?:const|let|var)\s+[\w{[][^=\n]*=|(?:async\s+)?function\b[^(\n]*\(|def\s+\w+\(|class\s+\w+[^\n]*[{:]\s*$|#include\b|#!\/|import\s+[^\n]*\bfrom\s+['"]|(?:SELECT|DELETE)\b[^\n]*\bFROM\b|(?:\$\s+)?(?:sudo|npm|npx|git|pip3?|brew|docker|curl|winget)\s+[\w-])/m.test(s)
