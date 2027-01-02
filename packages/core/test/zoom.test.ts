import { describe, it, expect } from 'vitest'
import { clampPan, fitScale, zoomAt } from '../src/webclient/zoom.js'

describe('zoom de l’aperçu', () => {
  const photo = { w: 4000, h: 3000 }
  const box = { w: 1224, h: 924 }
  it('montre l’image entière, sans agrandir une petite', () => {
    expect(fitScale(photo, box)).toBeCloseTo(0.3)
    expect(fitScale({ w: 100, h: 50 }, box)).toBe(2)
    expect(fitScale({ w: 0, h: 0 }, box)).toBe(1)
  })
  it('garde le point sous la souris', () => {
    const p = { x: 200, y: -100 }
    const before = { z: 0.3, x: 10, y: 20 }
    const after = zoomAt(before, 1.2, p)
    for (const k of ['x', 'y'] as const) expect((p[k] - after[k]) / after.z).toBeCloseTo((p[k] - before[k]) / before.z)
  })
  it('ne perd jamais l’image hors de la scène', () => {
    expect(clampPan({ z: 0.3, x: 500, y: 500 }, photo, box)).toEqual({ z: 0.3, x: 0, y: 0 })
    expect(clampPan({ z: 1, x: 9999, y: -9999 }, photo, box)).toEqual({ z: 1, x: (4000 - 1224) / 2, y: -(3000 - 924) / 2 })
  })
})
