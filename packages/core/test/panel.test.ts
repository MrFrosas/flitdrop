import { describe, expect, it } from 'vitest'
import { panelSpot } from '../src/host.js'

const size = { width: 372, height: 500 }
describe('panneau de l’icône de la barre', () => {
  it('Mac : sous l’icône, centré', () => {
    expect(panelSpot({ x: 1200, y: 0, width: 30, height: 24 }, { x: 0, y: 25, width: 1920, height: 1000 }, size)).toEqual({ x: 1029, y: 33 })
  })
  it('Mac : icône près du bord, le panneau reste dans l’écran', () => {
    expect(panelSpot({ x: 1890, y: 0, width: 30, height: 24 }, { x: 0, y: 25, width: 1920, height: 1000 }, size).x).toBe(1920 - 372 - 8)
  })
  it('Windows : au-dessus de la barre des tâches', () => {
    expect(panelSpot({ x: 1700, y: 1040, width: 24, height: 40 }, { x: 0, y: 0, width: 1920, height: 1032 }, size)).toEqual({ x: 1526, y: 524 })
  })
  it('second écran à gauche, coordonnées négatives', () => {
    const p = panelSpot({ x: -40, y: 1040, width: 24, height: 40 }, { x: -1920, y: 0, width: 1920, height: 1032 }, size)
    expect(p.x).toBe(-380)
  })
})
