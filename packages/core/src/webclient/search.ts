// Recherche dans l'historique : un seul champ pour les fichiers, les textes, les
// liens, les vidéos YouTube et ce qui a été copié. On écrit comme on parle :
// « le lien YouTube que j'avais copié il y a à peu près 3 jours ». La phrase est
// découpée en sens : une sorte (« photo », « code »), un moment (« hier soir »,
// « vor zwei Wochen »), un appareil, un sens (« reçu »), une taille, une idée
// (« un numéro de téléphone »), et les mots qui restent se cherchent dans le
// contenu, avec leurs synonymes et une faute de frappe permise. Rien d'exact :
// le plus proche est montré. Tout se passe sur l'ordinateur, sans rien
// télécharger. Sans DOM : testable tel quel.

export type Sort = 'photo' | 'shot' | 'video' | 'sound' | 'doc' | 'pdf' | 'sheet' | 'archive' | 'app' | 'link' | 'youtube' | 'code' | 'text' | 'email' | 'color'

export interface Doc {
  /** Ce qui se lit : nom du fichier, texte, adresse, titre de la vidéo. */
  text: string
  device?: string
  sorts: readonly Sort[]
  dir?: 'in' | 'out'
  ts: string
  /** taille d'un fichier, en octets */
  size?: number
  /** d'où il vient : un téléphone, un autre ordinateur, ou copié ici */
  place?: 'phone' | 'computer' | 'here'
  /** passé par le presse-papiers */
  copied?: boolean
}

/** Minuscules, sans accents. */
export const plain = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/ß/g, 'ss')
    .toLowerCase()

const list = (s: string): string[] => s.split(' ')

// mots français, anglais et allemands ensemble : on cherche souvent dans une
// autre langue que celle de l'app
const SORTS: Record<Sort, string> = {
  photo: 'photo photos image images picture pictures pic pics foto fotos bild bilder selfie selfies',
  shot: 'capture captures screenshot screenshots screen screens bildschirmfoto bildschirmfotos',
  video: 'video videos film films movie movies clip clips',
  sound: 'audio audios son sons sound sounds musique musiques music musik chanson chansons song songs vocal vocaux memo ton',
  doc: 'document documents doc docs dokument dokumente',
  pdf: 'pdf pdfs',
  sheet: 'tableau tableaux spreadsheet spreadsheets excel tabelle tabellen',
  archive: 'zip archive archives archiv',
  app: 'programme programmes program programs app apps programm logiciel logiciels software installeur installer',
  link: 'lien liens link links url urls site sites adresse web page',
  youtube: 'youtube yt',
  code: 'code codes script scripts',
  text: 'texte textes text texts note notes message messages nachricht nachrichten phrase paragraphe',
  email: 'email emails mail mails e-mail courriel',
  color: 'couleur couleurs color colors colour farbe farben',
}
const SORT_OF = new Map<string, Sort>(Object.entries(SORTS).flatMap(([k, v]) => list(v).map((w) => [w, k as Sort] as const)))
const IN = new Set(list('recu recus recue recues received empfangen erhalten arrive arrivee arrives'))
const OUT = new Set(list('envoye envoyes envoyee envoyees envoi sent gesendet geschickt'))
const COPIED = new Set(list('copie copies copiee copiees copier copied copy kopiert colle collee coller pasted'))
const PHONE = new Set(list('telephone telephones tel phone phones smartphone mobile handy'))
const COMPUTER = new Set(list('pc ordinateur ordi computer rechner'))
// petits mots, et tout ce qu'on dit autour de ce qu'on cherche
const SKIP = new Set(
  list(
    'de du des d la le les l un une et a au aux sur dans mon ma mes the of from on in my and an von vom der die das den dem ein eine einen und im am mit ' +
      'je j tu il elle on nous vous ils me m te t se s ce c cet cette ces ca cela que qu qui quoi dont ou y en ne n pas plus avais avait avez ai as ont etait etaient est sont ete suis etre avoir eu fait faire ' +
      'trouve trouver retrouve retrouver cherche chercher recherche montre montrer affiche afficher donne donner voir veux voudrais veut peux peut pourrais peut-etre stp svp merci moi toi lui leur son sa ses ton ta tes notre nos votre vos ' +
      'truc trucs chose choses machin genre environ peu pres presque dernier derniers derniere dernieres recent recents tout tous toute toutes avec sans par pour chez vers depuis pendant quand ou comme parle parlait contient contenant appele nomme via ete bien deja encore juste alors fichier fichiers element elements quelque quelques ' +
      'i you he she it we they that this these those which who what where when was were is are be been had have has did do does to for with by at about around like roughly maybe almost nearly some any all please find show search looking look give get want need last latest file files thing things stuff called named some something ' +
      'ich du er sie es wir ihr mir mich dir mein meine meinen meiner war waren ist sind habe hatte hat haben das dass der welche welches was wo wann zu zum zur fur bei auf aus an als nach uber etwa ungefahr circa fast bitte finde finden suche suchen zeig zeige zeigen letzte letzten letztes letzter datei dateien ding sache'
  )
)

// une idée, plusieurs mots : chercher « facture » trouve aussi « Rechnung.pdf »
const ALIKE = [
  'facture invoice rechnung bill',
  'cv resume curriculum lebenslauf',
  'contrat contract vertrag bail',
  'billet ticket boarding embarquement fahrkarte flugticket',
  'devis quote angebot estimate',
  'reservation booking buchung airbnb booking.com',
  'vacances holiday vacation urlaub voyage trip reise',
  'recette recipe rezept cuisine marmiton',
  'carte map maps itineraire route plan',
  'musique spotify deezer soundcloud music musik',
  'reunion meeting zoom teams meet besprechung visio',
  'rdv rendez-vous appointment termin',
  'colis tracking suivi chronopost colissimo dhl ups fedex paket sendung livraison',
  'password passwort mdp passcode',
  'twitter x.com tweet',
  'insta instagram',
  'facebook fb.com',
  'tiktok tik',
  'ia ai chatgpt claude gemini openai ki',
  'banque bank rib iban releve kontoauszug',
  'impot impots tax taxes steuer',
  'voiture car auto wagen',
  'maison house appartement flat haus wohnung immobilier',
  'mariage wedding hochzeit',
  'anniversaire birthday geburtstag',
  'amazon achat commande order bestellung',
].map(list)
const ALIKE_OF = new Map<string, string[]>(ALIKE.flatMap((g) => g.map((w) => [w, g] as const)))

const PHONE_NUMBER = /(?:^|[^\w/=])(?:\+|00)?\d(?:[ .()-]?\d){8,13}(?![\w/])/
const STREET = /\b\d{1,4}\s?(?:bis|ter)?,?\s+(?:rue|avenue|av|boulevard|bd|place|chemin|allee|impasse|route|quai|cours)\b|\b\d{1,5}\s+\w+\s+(?:street|st|road|rd|avenue|ave|lane|drive)\b|(?:strasse|str\.|platz|weg)\s+\d{1,4}\b/
const MONEY = /\d\s?(?:€|eur|euros?|\$|usd|£|chf)(?!\w)|[$£€]\s?\d/

// ---------- le temps ----------

const DAY = 86_400_000
const HOUR = 3_600_000
const startOfDay = (ms: number, back = 0) => {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime()
}
type Span = [from: number, to: number]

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
/** Un mois, même abrégé (« janv », « dec ») : -1 si ce n'en est pas un. */
function monthOf(w: string): number {
  months ??= calendar('month')
  const exact = months.get(w)
  if (exact !== undefined) return exact
  if (w.length < 3) return -1
  const hits = new Set([...months].filter(([m]) => m.startsWith(w)).map(([, i]) => i))
  return hits.size === 1 ? [...hits][0]! : -1
}

const NUMBERS: Record<string, number> = {}
for (const [i, v] of ['un une a an one ein eine einem einer', 'deux two zwei', 'trois three drei', 'quatre four vier', 'cinq five funf', 'six sechs', 'sept seven sieben', 'huit eight acht', 'neuf nine neun', 'dix ten zehn'].entries()) for (const w of list(v)) NUMBERS[w] = i + 1
Object.assign(NUMBERS, { onze: 11, eleven: 11, elf: 11, douze: 12, twelve: 12, zwolf: 12, quinze: 15, fifteen: 15, vingt: 20, twenty: 20, zwanzig: 20, trente: 30, thirty: 30, dreissig: 30, quelques: 3, few: 3, 'a few': 3, 'ein paar': 3, paar: 3, plusieurs: 4, several: 4, mehreren: 4, couple: 2, 'a couple of': 2 })
const NUM = `(\\d{1,3}|${Object.keys(NUMBERS).sort((a, b) => b.length - a.length).join('|')})`
const UNITS: [RegExp, number][] = [
  [/^(?:min|mn|minute)/, 60_000],
  [/^(?:h$|heure|hour|stunde)/, HOUR],
  [/^(?:j$|jour|day|tag)/, DAY],
  [/^(?:sem|week|woche)/, 7 * DAY],
  [/^(?:mois|month|monat)/, 30.4 * DAY],
  [/^(?:an|annee|year|jahr)/, 365 * DAY],
]
const UNIT = '(minutes?|min|mn|minuten|heures?|h|hours?|stunden?|jours?|j|days?|tage?n?|semaines?|sem|weeks?|wochen?|mois|months?|monate?n?|ans?|annees?|years?|jahre?n?)\\b'
const ABOUT = '(?:(?:a peu pres|environ|genre|presque|peut etre|a peine|plus ou moins|dans les|about|around|roughly|like|maybe|almost|nearly|etwa|ungefahr|circa|ca|fast) )*'
const ROUGH = /\b(?:a peu pres|environ|genre|presque|peut etre|plus ou moins|dans les|about|around|roughly|maybe|almost|nearly|etwa|ungefahr|circa|ca)\b/
const num = (w: string) => NUMBERS[w] ?? Number(w)
const unit = (w: string) => UNITS.find(([re]) => re.test(w))?.[1] ?? DAY

/** « il y a 3 jours » : ce jour-là, un peu élargi, davantage si c'est dit « à peu près ». */
function ago(n: number, u: number, now: number, rough: boolean, vague: boolean): Span {
  if (u < DAY) {
    const slack = Math.max(u === HOUR ? HOUR : 5 * 60_000, n * u * (rough || vague ? 0.5 : 0.3))
    return [now - n * u - slack, now - n * u + slack]
  }
  if (vague) return [startOfDay(now, Math.round((7 * n * u) / (3 * DAY))), now - u]
  const days = Math.round((n * u) / DAY)
  // 1 ou 2 jours : on s'en souvient juste ; au-delà, à un jour près, puis plus
  const slack = u === DAY ? (rough ? Math.max(1, Math.ceil(n * 0.4)) : n <= 2 ? 0 : Math.max(1, Math.round(n * 0.2))) : Math.round((u / DAY) * (rough ? 0.7 : 0.5))
  return [startOfDay(now, days + slack), startOfDay(now, days - slack - 1) - 1]
}

const monthSpan = (y: number, m: number): Span => [new Date(y, m, 1).getTime(), new Date(y, m + 1, 1).getTime() - 1]
/** Une date sans année est la dernière passée. */
function dateSpan(day: number, month: number, year: number | undefined, now: number): Span | null {
  if (month < 0 || month > 11 || day < 1 || day > 31) return null
  let y = year ?? new Date(now).getFullYear()
  if (!year && new Date(y, month, day).getTime() > now) y--
  return [new Date(y, month, day).getTime(), new Date(y, month, day + 1).getTime() - 1]
}
const monday = (now: number) => startOfDay(now, (new Date(now).getDay() + 6) % 7)

/** Moments dits en plusieurs mots. Chacun est retiré de la phrase. */
const PHRASES: [RegExp, (m: string[], now: number, rough: boolean) => Span | null][] = [
  [/\b(?:avant hier|the day before yesterday|day before yesterday|vorgestern)\b/, (_m, now) => [startOfDay(now, 2), startOfDay(now, 1) - 1]],
  [/\b(?:il y a |y a |ya |vor )?(?:une demi heure|half an hour|einer halben stunde)(?: ago)?\b/, (_m, now) => ago(30, 60_000, now, true, false)],
  [new RegExp(`\\b(?:il y a|y a|ya|ca fait|vor) ${ABOUT}${NUM} ${UNIT}`), (m, now, r) => ago(num(m[1]!), unit(m[2]!), now, r, /^(?:quelques|plusieurs|ein paar|paar|mehreren)$/.test(m[1]!))],
  [new RegExp(`\\b${ABOUT}${NUM} ${UNIT} ago\\b`), (m, now, r) => ago(num(m[1]!), unit(m[2]!), now, r, /^(?:a few|few|several)$/.test(m[1]!))],
  [new RegExp(`\\b(?:ces |les )?${NUM} (?:derniers|dernieres) ${UNIT}`), (m, now) => [startOfDay(now - num(m[1]!) * unit(m[2]!)), now]],
  [new RegExp(`\\b(?:last|past|letzten|depuis|seit) ${NUM} ${UNIT}`), (m, now) => [startOfDay(now - num(m[1]!) * unit(m[2]!)), now]],
  [/\b(?:semaine (?:derniere|passee)|last week|letzte[nr]? woche)\b/, (_m, now) => [startOfDay(monday(now), 7), monday(now) - 1]],
  [/\b(?:cette semaine|this week|diese[rn]? woche)\b/, (_m, now) => [monday(now), now]],
  [/\b(?:mois (?:dernier|passe)|last month|letzten monat)\b/, (_m, now) => monthSpan(new Date(now).getFullYear(), new Date(now).getMonth() - 1)],
  [/\b(?:ce mois ci|ce mois|this month|diesen monat)\b/, (_m, now) => [monthSpan(new Date(now).getFullYear(), new Date(now).getMonth())[0], now]],
  [/\b(?:(?:annee|an) (?:derniere|dernier|passee?)|last year|letztes jahr)\b/, (_m, now) => [new Date(new Date(now).getFullYear() - 1, 0, 1).getTime(), new Date(new Date(now).getFullYear(), 0, 1).getTime() - 1]],
  [/\b(?:cette annee|this year|dieses jahr)\b/, (_m, now) => [new Date(new Date(now).getFullYear(), 0, 1).getTime(), now]],
  [/\b(?:ce |le |last |dieses |letztes )?(?:week ?end|wochenende)(?: dernier| passe)?\b/, (_m, now) => {
    const sat = startOfDay(now, (new Date(now).getDay() + 1) % 7)
    return [sat, sat + 2 * DAY + 2 * HOUR - 1]
  }],
  [/\b(?:tout a l heure|a l instant|just now|gerade eben|vorhin|a minute ago)\b/, (_m, now) => [now - 6 * HOUR, now]],
  [/\b(?:recemment|recently|neulich|kurzlich|ces derniers jours|these days|last few days|letzten tage)\b/, (_m, now) => [startOfDay(now, 5), now]],
  [/\b(debut|mi|fin|early|mid|late|anfang|mitte|ende) ([a-z]{3,9})\b/, (m, now) => {
    const at: [number, number] = /^(?:debut|early|anfang)$/.test(m[1]!) ? [1, 11] : /^(?:mi|mid|mitte)$/.test(m[1]!) ? [10, 21] : [20, 31]
    const mo = monthOf(m[2]!)
    const a = dateSpan(at[0]!, mo, undefined, now)
    return a && [a[0], Math.min(new Date(new Date(a[0]).getFullYear(), mo + 1, 1).getTime() - 1, a[0] + (at[1]! - at[0]! + 1) * DAY)]
  }],
  [/\b(\d{1,2})(?:er|st|nd|rd|th)? ([a-z]{3,9})(?: (20\d\d))?\b/, (m, now) => dateSpan(Number(m[1]), monthOf(m[2]!), m[3] ? Number(m[3]) : undefined, now)],
  [/\b([a-z]{3,9}) (\d{1,2})(?:st|nd|rd|th)?(?: (20\d\d))?\b/, (m, now) => dateSpan(Number(m[2]), monthOf(m[1]!), m[3] ? Number(m[3]) : undefined, now)],
]

/** Le moment que dit un seul mot, ou null si ce n'en est pas un. */
function momentOf(w: string, now: number): Span | null {
  if (/^(aujourd|aujourdhui|today|heute)$/.test(w)) return [startOfDay(now), Infinity]
  if (/^(hier|yesterday|gestern)$/.test(w)) return [startOfDay(now, 1), startOfDay(now) - 1]
  if (/^(semaine|week|woche)$/.test(w)) return [startOfDay(now, 7), Infinity]
  if (/^(mois|month|monat)$/.test(w)) return [startOfDay(now, 31), Infinity]
  months ??= calendar('month')
  weekdays ??= calendar('weekday')
  const m = months.get(w)
  if (m !== undefined) {
    const y = new Date(now).getFullYear()
    return monthSpan(m > new Date(now).getMonth() ? y - 1 : y, m)
  }
  const d = weekdays.get(w)
  // « lundi » : celui de la semaine écoulée, pas tous les lundis
  if (d !== undefined) {
    const at = startOfDay(now, (new Date(now).getDay() - d + 7) % 7)
    return [at, at + DAY - 1]
  }
  if (/^20\d\d$/.test(w)) return [new Date(Number(w), 0, 1).getTime(), new Date(Number(w) + 1, 0, 1).getTime() - 1]
  return null
}
const PARTS: [RegExp, number, number][] = [
  [/^(?:matin|matinee|morning|morgens?|vormittag)$/, 5, 12],
  [/^(?:midi|noon|mittag|mittags)$/, 11, 14],
  [/^(?:aprem|afternoon|nachmittag)$/, 12, 18],
  [/^(?:soir|soiree|evening|abend|tonight)$/, 17, 27],
  [/^(?:nuit|night|nacht)$/, 21, 30],
]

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
function read(d: Doc): Ready {
  let r = ready.get(d)
  if (!r) ready.set(d, (r = { hay: plain(`${d.text.slice(0, MAX)} ${d.device ?? ''}`) }))
  return r
}
const vocabulary = (r: Ready): string[] => (r.words ??= words(r.hay).slice(0, MAX_WORDS))
/** Le mot entier : « hier » n'est pas dans « fichier ». */
function whole(hay: string, w: string): boolean {
  const edge = (c: string | undefined) => !c || !/[\p{L}\p{N}]/u.test(c)
  for (let i = hay.indexOf(w); i >= 0; i = hay.indexOf(w, i + 1)) if (edge(hay[i - 1]) && edge(hay[i + w.length])) return true
  return false
}

// ---------- la phrase ----------

interface Want {
  weight: number
  /** préféré, pas exigé : gardé s'il laisse quelque chose */
  soft?: boolean
  not?: boolean
  /** mot du contenu : oublié s'il n'est nulle part */
  word?: string
  test: (d: Doc, r: Ready) => boolean
}
export interface Seen {
  sorts: Sort[]
  span?: Span
  dir?: 'in' | 'out'
}
export interface Asked {
  wants: Want[]
  seen: Seen
  order: 'recent' | 'oldest' | 'biggest'
  limit: number
}

const MB = 1024 * 1024
const bytes = (n: string, u: string) => Number(n.replace(',', '.')) * (/^k/.test(u) ? 1024 : /^[gt]/.test(u) ? 1024 * MB : MB)

/** Ce que dit une phrase ; null si rien n'est demandé. */
export function understand(q: string, now = Date.now()): Asked | null {
  const wants: Want[] = []
  const seen: Seen = { sorts: [] }
  let order: Asked['order'] = 'recent'
  let limit = Infinity
  let s = plain(q.slice(0, 300)).replace(/aujourd['’]hui/g, 'aujourdhui')
  const take = (re: RegExp, f: (m: [string, ...string[]]) => boolean | void) => {
    const m = re.exec(s)
    if (m && f([m[0], ...m.slice(1)]) !== false) s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)
  }
  const inSpan = (sp: Span, lit?: string) => {
    seen.span = seen.span ? [Math.max(seen.span[0], sp[0]), Math.min(seen.span[1], sp[1])] : sp
    wants.push({
      weight: 2,
      test: (d, r) => {
        const x = Date.parse(d.ts)
        return (x >= sp[0] && x <= sp[1]) || (!!lit && whole(r.hay, lit))
      },
    })
  }
  const sortWant = (sorts: Sort[], lit: string[] = []) => {
    seen.sorts.push(...sorts)
    wants.push({ weight: 3, test: (d, r) => sorts.some((k) => d.sorts.includes(k)) || lit.some((w) => whole(r.hay, w)) })
  }

  // tailles et dates en chiffres, avant que la ponctuation ne disparaisse
  take(/(plus de|au moins|over|more than|uber|mehr als|superieur a|>)\s*(\d+(?:[.,]\d+)?)\s*(ko|kb|mo|mb|go|gb|to|tb)\b/, (m) => void wants.push({ weight: 2, test: (d) => (d.size ?? 0) >= bytes(m[2]!, m[3]!) }))
  take(/(moins de|under|less than|unter|weniger als|inferieur a|<)\s*(\d+(?:[.,]\d+)?)\s*(ko|kb|mo|mb|go|gb|to|tb)\b/, (m) => void wants.push({ weight: 2, test: (d) => d.size !== undefined && d.size <= bytes(m[2]!, m[3]!) }))
  take(/\b(\d{1,2})[/.](\d{1,2})(?:[/.](20\d\d|\d\d))?\b/, (m) => {
    const y = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : undefined
    const sp = dateSpan(Number(m[1]), Number(m[2]) - 1, y, now)
    return sp ? inSpan(sp, m[0]) : false
  })
  // « à 15 h 30 », « 3pm », « um 15 Uhr »
  take(/\b(?:vers|a|at|um|gegen|around)?\s*(\d{1,2})\s*(?:h|:|uhr)\s*(\d{2})?\b(?!\s*ago)|\b(?:at\s*)?(\d{1,2})\s*(am|pm)\b/, (m) => {
    if (/\b(?:il y a|y a|ya|vor)\s[^\d]*$/.test(s.slice(0, s.indexOf(m[0])) + ' ')) return false
    const h = m[3] ? (Number(m[3]) % 12) + (m[4] === 'pm' ? 12 : 0) : Number(m[1])
    if (h > 24) return false
    const at = h * 60 + Number(m[2] ?? 0)
    const lit = m[0].trim().replace(/^(?:vers|a|at|um|gegen|around)\s+/, '')
    wants.push({
      weight: 2,
      test: (d, r) => {
        const x = new Date(d.ts)
        return Math.abs(x.getHours() * 60 + x.getMinutes() - at) <= (m[2] ? 25 : 60) || whole(r.hay, lit)
      },
    })
  })

  s = s.replace(/[^\p{L}\p{N}#@.+]+/gu, ' ').replace(/\.(?=\s|$)/g, ' ').replace(/\s+/g, ' ')
  const rough = ROUGH.test(s)
  for (const [re, f] of PHRASES)
    take(re, (m) => {
      const sp = f(m, now, rough)
      return sp ? inSpan(sp) : false
    })
  // « cet après-midi », « this morning » : aujourd'hui
  s = s.replace(/\bapres midi\b/g, 'aprem')
  take(/\b(?:ce|cet|cette|this) (?=(?:matin|aprem|soir|nuit|midi|morning|afternoon|evening)\b)/, () => inSpan([startOfDay(now), Infinity]))
  take(/\blast night\b/, () => (inSpan([startOfDay(now, 1) + 17 * HOUR, startOfDay(now) + 5 * HOUR]), undefined))
  take(/\bheute morgen\b/, () => inSpan([startOfDay(now), startOfDay(now) + 12 * HOUR]))

  // « les 5 dernières photos »
  take(new RegExp(`\\b(?:les )?${NUM} (?:dernier|derniere|derniers|dernieres|latest|last)\\b|\\b(?:last|latest|letzten) ${NUM}\\b`), (m) => void (limit = num(m[1] ?? m[2]!)))
  take(/\b(?:la |le |les )?plus (?:ancien|vieux|vieille)\w*|\boldest\b|\balteste\w*/, () => void (order = 'oldest'))
  take(/\b(?:la |le |les )?plus (?:gros|lourd|grand|volumineu)\w*|\b(?:biggest|largest|heaviest|grosste\w*)\b/, () => void (order = 'biggest'))
  take(/\b(?:gros|grosse|grosses|lourd|lourds|big|large|huge|heavy|grosse[nrs]?) (?=fichier|file|video|photo|image|document|datei|film)/, () => void wants.push({ weight: 2, test: (d) => (d.size ?? 0) >= (d.sorts.includes('photo') ? 5 * MB : 50 * MB) }))

  // « qu'on m'a envoyé », « envoyé depuis l'iPhone » : reçu
  const way = (dir: 'in' | 'out', lit?: string) => {
    seen.dir = dir
    wants.push({ weight: 1, test: (d, r) => d.dir === dir || (!!lit && whole(r.hay, lit)) })
  }
  take(/\bm (?:a|as|ont|avait|avaient) (?:envoye|transfere|partage)\w*|\bsent (?:to )?me\b|\bmir (?:\w+ )?(?:geschickt|gesendet)\b|\b(?:envoye|transfere|sent|gesendet|geschickt)\w* (?=(?:depuis|from|by|par|vom|von|du|de)\b)/, () => way('in'))
  take(/\bpresse papiers?\b|\bclipboard\b|\bzwischenablage\b/, (m) => void wants.push({ weight: 2, test: (d, r) => d.copied === true || whole(r.hay, m[0]) }))

  // idées : ce que le contenu est, pas ce qu'il dit
  const idea = (re: RegExp, like: RegExp, lit: string[] = []) => take(re, () => void wants.push({ weight: 3, test: (_d, r) => like.test(r.hay.slice(0, 4000)) || lit.some((w) => r.hay.includes(w)) }))
  idea(/\b(?:numeros?(?: de)? (?:tel\w*|telephone|portable|mobile)|phone numbers?|telefonnummern?|handynummer)\b/, PHONE_NUMBER)
  idea(/\b(?:adresse postale|adresse de|street address|postal address|anschrift)\b/, STREET)
  idea(/\b(?:prix|montant|tarif|price|amount|preis|betrag)\b/, MONEY, ['prix', 'price', 'preis', 'tarif'])
  take(/\bmots? de passe\b/, () => void wants.push({ weight: 3, test: (_d, r) => ['mot de passe', ...ALIKE_OF.get('password')!].some((w) => r.hay.includes(w)) }))
  take(/\bcaptures? d ecran\b|\bscreen shots?\b/, (m) => sortWant(['shot'], [m[0]]))
  take(/\b(?:long|longs|grand|langer?) (?:texte?s?|message|article)\b/, () => void (sortWant(['text']), wants.push({ weight: 2, test: (d) => d.text.length > 600 })))

  const asked = s.split(' ').map((w) => w.replace(/^[.+]+/, '')).filter(Boolean)
  const before = wants.length
  let not = false
  // rien que des petits mots (« le ») : on les cherche quand même
  const only = before === 0 && order === 'recent' && limit === Infinity && asked.every((w) => SKIP.has(w))
  for (let i = 0; i < asked.length; i++) {
    const w = asked[i]!
    const start = wants.length
    if (/^(?:sauf|hormis|except|without|ohne|excluding)$/.test(w)) {
      not = true
      continue
    }
    const sort = SORT_OF.get(w)
    const when = momentOf(w, now)
    const part = PARTS.find(([re]) => re.test(w))
    if (only) wants.push({ weight: 3, word: w, test: (_d, r) => r.hay.includes(w) })
    else if (sort) {
      const sorts = [sort]
      const lit = [w]
      // « photos et vidéos » : l'une ou l'autre
      while (/^(?:et|ou|and|or|und|oder)$/.test(asked[i + 1] ?? '') && SORT_OF.has(asked[i + 2] ?? '')) {
        sorts.push(SORT_OF.get(asked[i + 2]!)!)
        lit.push(asked[i + 2]!)
        i += 2
      }
      // « image » trouve aussi une capture ; « adresse » aussi une rue
      if (w === 'adresse') wants.push({ weight: 3, test: (d, r) => d.sorts.includes('link') || d.sorts.includes('email') || whole(r.hay, w) || STREET.test(r.hay.slice(0, 4000)) })
      else sortWant(sorts, lit)
      if (ALIKE_OF.has(w)) {
        const prev = wants.pop()!
        const more = ALIKE_OF.get(w)!
        wants.push({ ...prev, test: (d, r) => prev.test(d, r) || more.some((x) => whole(r.hay, x)) })
      }
    } else if (when) inSpan(when, w)
    else if (part) {
      wants.push({
        weight: 1,
        test: (d, r) => {
          const h = new Date(d.ts).getHours()
          return (h >= part[1] && h < part[2]) || h + 24 < part[2] || whole(r.hay, w)
        },
      })
    } else if (IN.has(w)) way('in', w)
    else if (OUT.has(w)) way('out', w)
    else if (COPIED.has(w)) wants.push({ weight: 1, soft: true, test: (d) => d.copied === true })
    else if (PHONE.has(w)) wants.push({ weight: 1, soft: true, test: (d, r) => d.place === 'phone' || whole(r.hay, w) })
    else if (COMPUTER.has(w)) wants.push({ weight: 1, soft: true, test: (d, r) => d.place === 'computer' || d.place === 'here' || whole(r.hay, w) })
    else if (!SKIP.has(w)) {
      const alike = ALIKE_OF.get(w) ?? []
      // pluriel : « contrats » trouve « contrat.pdf »
      const stem = w.length >= 5 && /[sx]$/.test(w) ? w.slice(0, -1) : w
      const alikeStem = alike.length ? [] : (ALIKE_OF.get(stem) ?? [])
      // « yotube », « vidoe » : une sorte mal écrite
      const typo = w.length >= 5 ? [...SORT_OF].find(([k]) => k.length >= 5 && near(w, k))?.[1] : undefined
      if (typo) seen.sorts.push(typo)
      wants.push({
        weight: 3,
        word: w,
        test: (d, r) => {
          if (w.length < 3 ? vocabulary(r).some((x) => x.startsWith(w)) : r.hay.includes(stem)) return true
          for (const x of [...alike, ...alikeStem]) if (x !== w && whole(r.hay, x)) return true
          if (typo && d.sorts.includes(typo)) return true
          // faute de frappe : seulement sur un vrai mot
          if (w.length < 5) return false
          return vocabulary(r).some((x) => near(w, x) || (x.length > w.length && near(w, x.slice(0, w.length))))
        },
      })
    }
    if (not && wants.length > start) {
      for (const k of wants.slice(start)) k.not = true
      not = false
    }
  }
  if (wants.length === 0 && order === 'recent' && limit === Infinity) return null
  // seul, un critère « préféré » devient la demande
  if (wants.length > 0 && wants.every((k) => k.soft)) for (const k of wants) k.soft = false
  return { wants, seen, order, limit }
}

const holds = (k: Want, d: Doc): boolean => k.test(d, read(d)) !== (k.not === true)

/** Prépare une recherche exacte ; null si rien n'est demandé. */
export function query(q: string, now = Date.now()): ((d: Doc) => boolean) | null {
  const a = understand(q, now)
  return a && ((d) => a.wants.every((k) => k.soft || holds(k, d)))
}

export interface Found<T> {
  items: T[]
  /** faux : rien ne répond à tout, voici le plus proche */
  exact: boolean
  order: Asked['order']
  seen: Seen
}

/** Ce qui répond à une phrase, du plus récent au plus ancien ; null si rien
 *  n'est demandé. Rien d'exact : les mots introuvables sont oubliés, puis le
 *  plus ressemblant est proposé. */
export function search<T>(q: string, all: readonly T[], docOf: (x: T) => Doc, now = Date.now()): Found<T> | null {
  const a = understand(q, now)
  if (!a) return null
  const hard = a.wants.filter((k) => !k.soft)
  const rows = all.map((x) => ({ x, d: docOf(x) }))
  let exact = true
  let hits = rows.filter(({ d }) => hard.every((k) => holds(k, d)))
  if (hits.length === 0 && hard.length > 1) {
    exact = false
    const got = rows.map(({ d }) => hard.map((k) => holds(k, d)))
    // un mot qui n'est nulle part ne cache pas le reste
    const kept = hard.map((k, i) => !(k.word && !got.some((g) => g[i])))
    if (kept.some(Boolean) && !kept.every(Boolean)) hits = rows.filter((_r, n) => got[n]!.every((ok, i) => ok || !kept[i]))
    if (hits.length === 0) {
      const total = hard.reduce((n, k) => n + k.weight, 0)
      const score = got.map((g, n) => {
        let sum = hard.reduce((acc, k, i) => acc + (g[i] ? k.weight : 0), 0)
        // juste à côté du moment demandé : presque bon
        const sp = a.seen.span
        if (sp && sum < total) {
          const at = Date.parse(rows[n]!.d.ts)
          const off = at < sp[0] ? sp[0] - at : at > sp[1] ? at - sp[1] : 0
          if (off > 0) sum += 1 / (1 + off / Math.max(DAY, Math.min(sp[1], now) - sp[0]))
        }
        return sum / total
      })
      const best = score.reduce((m, x) => Math.max(m, x), 0)
      hits = best < 0.4 ? [] : rows.filter((_r, n) => score[n]! >= best - 0.08)
    }
  }
  if (a.order === 'biggest') hits = hits.filter(({ d }) => d.size !== undefined)
  for (const k of a.wants) {
    if (!k.soft) continue
    const some = hits.filter(({ d }) => holds(k, d))
    if (some.length > 0) hits = some
  }
  const time = (r: { d: Doc }) => Date.parse(r.d.ts)
  hits.sort((p, r) => (a.order === 'biggest' ? (r.d.size ?? 0) - (p.d.size ?? 0) : a.order === 'oldest' ? time(p) - time(r) : time(r) - time(p)))
  return { items: hits.slice(0, a.limit).map((h) => h.x), exact, order: a.order, seen: a.seen }
}

/** Du code, même sur une ligne ? Seulement des signes qu'une phrase n'a pas :
 *  des parenthèses ou un « ; » ne suffisent pas. Pour un texte court (2 Ko). */
export const looksLikeCode = (s: string): boolean =>
  /=>|<\/\w+>|\w\([^()\n]*\)\s*[;{]|\{[^{}]*[:;=][^{}]*\}/.test(s) ||
  /^\s*(?:(?:const|let|var)\s+[\w{[][^=\n]*=|(?:async\s+)?function\b[^(\n]*\(|def\s+\w+\(|class\s+\w+[^\n]*[{:]\s*$|#include\b|#!\/|import\s+[^\n]*\bfrom\s+['"]|(?:SELECT|DELETE)\b[^\n]*\bFROM\b|(?:\$\s+)?(?:sudo|npm|npx|git|pip3?|brew|docker|curl|winget)\s+[\w-])/m.test(s)
