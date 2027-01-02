// Les calculs du zoom de l'aperçu, sans DOM : x et y sont le centre de l'image,
// comptés depuis le milieu de la scène.
export interface Cam {
  z: number
  x: number
  y: number
}
interface Size {
  w: number
  h: number
}

/** Image entière visible, avec un peu d'air ; une petite image est doublée, pas plus. */
export function fitScale(img: Size, box: Size): number {
  if (img.w <= 0 || img.h <= 0 || box.w <= 0 || box.h <= 0) return 1
  return Math.min(2, (box.w - 24) / img.w, (box.h - 24) / img.h)
}

/** Nouvelle échelle, le point sous la souris ne bouge pas. */
export function zoomAt(c: Cam, z: number, p: { x: number; y: number }): Cam {
  const k = z / c.z
  return { z, x: p.x - (p.x - c.x) * k, y: p.y - (p.y - c.y) * k }
}

/** L'image ne quitte jamais la scène : centrée si elle tient, bord à bord sinon. */
export function clampPan(c: Cam, img: Size, box: Size): Cam {
  const lim = (n: number, size: number, room: number) => {
    const over = (size * c.z - room) / 2
    return over <= 0 ? 0 : Math.max(-over, Math.min(over, n))
  }
  return { z: c.z, x: lim(c.x, img.w, box.w), y: lim(c.y, img.h, box.h) }
}
