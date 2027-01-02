// Jauge de l'historique du presse-papiers, et curseur de la taille maximale :
// ce que CET ordinateur supporte, pas un chiffre au hasard.
export interface Machine {
  ram: number
  cores: number
  disk: { free: number; total: number } | null
  clip: { items: number; bytes: number; perDay: number }
}
const GB = 1024 ** 3

/** Crans du curseur : 50 copies à 3000. */
export const CLIP_STEPS = [50, 100, 200, 500, 1000, 1500, 2000, 3000]
/** Crans de la taille maximale d'un fichier, en Mo. */
export const SIZE_STEPS = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072]
export const DAY_STEPS = [1, 7, 30, 90]

/** Copies gardées sans peine : mesuré au banc d'essai (test/cliphistory-stress),
 *  une recherche parmi 3000 copies prend quelques centièmes de seconde sur un
 *  ordinateur de 8 Go à 4 coeurs. */
export const comfortable = (m: Machine): number => Math.round(Math.min(8000, (m.ram / GB + 0.6) * 375 * Math.min(1, Math.max(0.5, m.cores / 4))))

/** Copies réellement gardées : le nombre choisi, ou moins si elles sont
 *  effacées avant. Sans habitude connue (moins d'un jour) : le pire cas. */
export const kept = (items: number, days: number, m: Machine): number => (m.clip.perDay >= 1 ? Math.min(items, Math.ceil(m.clip.perDay * days)) : items)

export interface Load {
  level: 'light' | 'medium' | 'heavy'
  kept: number
  /** place prise sur le disque, en octets */
  bytes: number
}
export function load(items: number, days: number, m: Machine): Load {
  const n = kept(items, days, m)
  // une copie moyenne : celles déjà gardées, sinon 60 Ko (des textes et
  // quelques captures)
  const each = m.clip.items >= 20 ? m.clip.bytes / m.clip.items : 60 * 1024
  // le magasin ne dépasse jamais 2 Go d'images
  const bytes = Math.min(n * each, 2 * GB)
  const share = Math.max(n / comfortable(m), m.disk ? bytes / Math.max(1, m.disk.free * 0.1) : 0)
  return { level: share <= 0.5 ? 'light' : share <= 1 ? 'medium' : 'heavy', kept: n, bytes }
}

/** Tailles proposées : jusqu'à ce que le disque peut recevoir, au moins 4 Go.
 *  Le réglage déjà choisi reste toujours dans la liste. */
export function sizeSteps(disk: Machine['disk'], current: number): number[] {
  const room = disk ? disk.free / 1024 ** 2 : Infinity
  const out = SIZE_STEPS.filter((mb) => mb <= 4096 || mb <= room)
  if (!out.includes(current)) out.push(current)
  return out.sort((a, b) => a - b)
}
