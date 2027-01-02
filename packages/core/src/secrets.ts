// Reconnaît, dans ce qui vient d'être copié, ce qui ne devrait pas s'afficher en
// clair : clé d'accès, mot de passe, code reçu par SMS, carte bancaire. Tout se
// passe sur l'ordinateur, rien n'est envoyé nulle part. Les mots de passe
// marqués par un gestionnaire (1Password, NordPass…) n'arrivent jamais jusqu'ici :
// le surveilleur les ignore déjà (clipwatch.ts).
// Dans le doute, rien n'est masqué : un lien, une phrase, un nom de fichier ou un
// bout de code doivent rester lisibles. Sans DOM : servi aussi à la page.

export type SecretKind = 'key' | 'password' | 'code' | 'card'

// début (ou forme) propre à un service : la certitude la plus forte
const KNOWN_KEY = new RegExp(
  [
    'sk-[A-Za-z0-9_-]{16,}', // OpenAI, Anthropic
    '(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}', // Stripe
    'whsec_[A-Za-z0-9+/=]{16,}',
    'pdl_(?:live|sdbx)_[A-Za-z0-9_]{16,}', // Paddle
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_[A-Za-z0-9_]{20,}',
    'glpat-[A-Za-z0-9_-]{16,}',
    '(?:AKIA|ASIA)[0-9A-Z]{16}',
    'AIza[0-9A-Za-z_-]{30,}',
    'ya29\\.[0-9A-Za-z_-]{20,}',
    'xox[abeoprs]-[A-Za-z0-9-]{10,}',
    'npm_[A-Za-z0-9]{30,}',
    'hf_[A-Za-z0-9]{20,}',
    'gsk_[A-Za-z0-9]{20,}',
    'dop_v1_[a-f0-9]{40,}',
    'shp(?:at|ca|pa|ss)_[a-fA-F0-9]{20,}',
    'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}', // SendGrid
    'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}', // JWT
  ].join('|')
)
const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,24}PRIVATE KEY-----/
// ligne de fichier .env : NOM_KEY=valeur
const ENV_LINE = /(?:^|\n)\s*(?:export\s+)?[A-Za-z0-9_]{0,40}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD)[A-Za-z0-9_]{0,20}\s*=\s*["']?[^\s"']{8,}/
// « Mot de passe : … » sur une seule ligne
const LABELLED = /^(?:mot de passe|mdp|password|passwort|kennwort|passphrase|pwd|pass)\s*[:=]\s*\S{4,}$/i
const CODE_6 = /^(?:G-)?\d{3}[ -]?\d{3}$/
const FILE_LIKE = /\.[a-z][a-z0-9]{1,4}$/i

/** Nombre de passages d'une lettre à un chiffre (ou l'inverse). */
function swaps(s: string): number {
  let n = 0
  for (let i = 1; i < s.length; i++) if (/\d/.test(s[i]!) !== /\d/.test(s[i - 1]!)) n++
  return n
}

/** Hasard d'un texte, en bits par caractère. */
function entropy(s: string): number {
  const seen = new Map<string, number>()
  for (const c of s) seen.set(c, (seen.get(c) ?? 0) + 1)
  let h = 0
  for (const n of seen.values()) h -= (n / s.length) * Math.log2(n / s.length)
  return h
}

/** Contrôle de Luhn : un numéro de carte, pas un numéro quelconque. */
function luhn(digits: string): boolean {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9
    sum += d
  }
  return sum % 10 === 0
}

export function secretKind(text: string): SecretKind | null {
  // au-delà, c'est un document ; seule une clé privée peut y tenir
  const head = text.length > 8000 ? text.slice(0, 8000) : text
  if (PRIVATE_KEY.test(head)) return 'key'
  if (text.length > 4000) return null
  const s = head.trim()
  if (!s) return null
  if (CODE_6.test(s)) return 'code'
  if (ENV_LINE.test(s)) return 'key'
  if (/\s/.test(s)) {
    if (/^(?:\d[ ]?){13,19}$/.test(s)) return luhn(s.replace(/ /g, '')) ? 'card' : null
    if (LABELLED.test(s)) return 'password'
    if (/^(?:Bearer|Basic|token) [A-Za-z0-9+/=._-]{16,}$/i.test(s)) return 'key'
    return null
  }
  // un seul « mot » à partir d'ici
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^www\./i.test(s)) return null
  const known = KNOWN_KEY.exec(s)
  if (known && known[0].length >= s.length * 0.6) return 'key'
  if (LABELLED.test(s)) return 'password'
  if (/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(s)) return null // adresse e-mail
  if (/^\d{13,19}$/.test(s)) return luhn(s) ? 'card' : null
  if (FILE_LIKE.test(s) || /^(?:[~.]?\/|[A-Za-z]:\\)/.test(s)) return null // fichier, chemin
  const [lower, upper, digit] = [/[a-z]/.test(s), /[A-Z]/.test(s), /\d/.test(s)]
  if (!digit || (!lower && !upper)) return null
  // longue suite sans sens : une clé. Les empreintes Git (40, 64) et les
  // identifiants en tirets (UUID) sont courants et sans danger.
  if (s.length >= 24 && s.length <= 512 && /^[A-Za-z0-9_\-+/=.]+$/.test(s)) {
    if (/^[0-9a-f]+$/i.test(s)) return s.length === 32 || s.length === 48 ? 'key' : null
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(s)) return null
    const words = s.split(/[-_./]/).filter((w) => /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+|\d+)$/.test(w)).length
    if (words >= s.split(/[-_./]/).length / 2) return null // nom-avec-des-tirets
    return swaps(s) >= 4 && entropy(s) >= 3.5 ? 'key' : null
  }
  if (s.length < 8 || s.length > 64 || !lower || !upper) return null
  // du code (parenthèses, points-virgules…) ou une version de paquet n'en est pas un
  if (/[()[\]{}<>;,"'`|\\]/.test(s) || /@\d/.test(s) || /[A-Za-z]\.[A-Za-z]/.test(s)) return null
  if (/[!@#$%^&*?+=~€£§]/.test(s)) return 'password'
  return s.length <= 32 && /^[A-Za-z0-9_-]+$/.test(s) && swaps(s) >= 3 ? 'password' : null
}
