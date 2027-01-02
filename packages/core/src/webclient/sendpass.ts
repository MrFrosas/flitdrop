// Envoi des morceaux d'un fichier, plusieurs à la fois (page du téléphone).
// Séparé de phone.ts pour être testé sous Node.
//
// Nombre de morceaux en route (« voies ») : jusqu'à `max` quand le lien tient.
// Après une coupure, la moitié : sur un wifi très lent, 4 morceaux de 8 Mo
// qui se partagent le débit n'arrivaient jamais au bout du délai du PC et
// repartaient de zéro sans fin. Trois morceaux réussis d'affilée rendent une
// voie, jusqu'à revenir à `max`.

export interface Lanes {
  lanes: number
  okStreak: number
}

/** Une passe : les morceaux pas encore confirmés, `st.lanes` à la fois, chacun
 *  remplacé dès qu'il est confirmé. À la première erreur on n'en lance plus,
 *  on attend ceux en route, et on rend les erreurs (vide : tout est passé). */
export function runPass<F>(
  chunks: number,
  acked: Set<number>,
  st: Lanes,
  max: number,
  sendOne: (n: number) => Promise<void>,
  toFail: (e: unknown) => F
): Promise<F[]> {
  return new Promise((resolve) => {
    const fails: F[] = []
    let cursor = 0
    let active = 0
    const launch = () => {
      while (active < st.lanes && fails.length === 0) {
        while (cursor < chunks && acked.has(cursor)) cursor++
        if (cursor >= chunks) break
        const n = cursor++
        active++
        sendOne(n)
          .then(
            () => {
              // le lien tient de nouveau : une voie de plus
              if (++st.okStreak >= 3 && st.lanes < max) {
                st.lanes++
                st.okStreak = 0
              }
            },
            (e: unknown) => {
              fails.push(toFail(e))
            }
          )
          .finally(() => {
            active--
            launch()
          })
      }
      if (active === 0) resolve(fails)
    }
    launch()
  })
}

/** Après une coupure : moitié moins de morceaux à la fois (au moins un). */
export function afterFailure(st: Lanes): void {
  st.lanes = Math.max(1, Math.ceil(st.lanes / 2))
  st.okStreak = 0
}

// Plusieurs fichiers à la fois. Un lot de photos partait une par une : entre
// deux, le réseau ne faisait rien le temps d'annoncer la suivante. Les morceaux
// de tous les fichiers se partagent les mêmes voies : rien de plus en mémoire
// ni sur le wifi qu'avec un seul fichier.

/** Au plus `free` tâches en même temps, dans l'ordre des demandes. */
export class Gate {
  private waiting: (() => void)[] = []
  constructor(private free: number) {}
  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.free > 0) this.free--
    else await new Promise<void>((go) => this.waiting.push(go))
    try {
      return await job()
    } finally {
      const next = this.waiting.shift()
      // la place passe directement au suivant
      if (next) next()
      else this.free++
    }
  }
}

/** Fichiers en route à la fois : quatre petits, ou deux gros (`big`). Dans
 *  l'ordre du lot. `send` rend false pour arrêter là (limite du jour) : plus
 *  rien ne part. Rend les rangs non partis, dans l'ordre (`send` a répondu
 *  false pour eux, ou ils n'ont pas été tentés). */
export async function runFiles(count: number, big: (i: number) => boolean, send: (i: number) => Promise<boolean>): Promise<number[]> {
  const left: number[] = []
  let next = 0
  let load = 0
  let stop = false
  await new Promise<void>((resolve) => {
    const launch = () => {
      while (next < count && !stop) {
        const w = big(next) ? 2 : 1
        if (load + w > 4) break
        const i = next++
        load += w
        void send(i)
          .catch(() => true)
          .then((ok) => {
            load -= w
            if (!ok) {
              stop = true
              left.push(i)
            }
            launch()
          })
      }
      if (load === 0) resolve()
    }
    launch()
  })
  while (next < count) left.push(next++)
  return left.sort((a, b) => a - b)
}
