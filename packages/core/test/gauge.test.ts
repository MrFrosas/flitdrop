import { describe, expect, it } from 'vitest'
import { CLIP_STEPS, comfortable, kept, load, sizeSteps, type Machine } from '../src/webclient/gauge.js'

const GB = 1024 ** 3
const pc = (ram: number, cores: number, free: number, perDay = 0, items = 0, bytes = 0): Machine => ({ ram: ram * GB, cores, disk: { free: free * GB, total: 500 * GB }, clip: { items, bytes, perDay } })

describe('jauge du presse-papiers', () => {
  it('petit ordinateur : vert, orange puis rouge', () => {
    const m = pc(3.8, 2, 40)
    expect(CLIP_STEPS.map((n) => load(n, 90, m).level)).toEqual(['light', 'light', 'light', 'medium', 'heavy', 'heavy', 'heavy', 'heavy'])
  })
  it('gros ordinateur : 3000 copies sans peine', () => {
    expect(load(3000, 90, pc(31.8, 16, 400)).level).toBe('light')
    expect(load(3000, 90, pc(7.8, 4, 400)).level).toBe('medium')
  })
  it('effacer plus tôt allège', () => {
    const m = pc(3.8, 2, 40, 30, 200, 4e6)
    expect(kept(3000, 7, m)).toBe(210)
    expect(load(3000, 7, m).level).toBe('light')
    expect(load(3000, 90, m).level).toBe('heavy')
  })
  it('un disque presque plein alourdit, même avec beaucoup de mémoire', () => {
    const m = pc(64, 16, 1, 0, 100, 100 * 900_000)
    expect(load(3000, 90, m).level).toBe('heavy')
    expect(load(50, 90, m).level).toBe('light')
  })
  it('jamais plus de 2 Go annoncés', () => {
    expect(load(3000, 90, pc(64, 16, 900, 0, 100, 100 * 9e6)).bytes).toBe(2 * GB)
    expect(comfortable(pc(128, 32, 100))).toBe(8000)
  })
  it('taille maximale : ce que le disque peut recevoir', () => {
    expect(sizeSteps({ free: 20 * GB, total: 0 }, 4096)).toEqual([512, 1024, 2048, 4096, 8192, 16384])
    expect(sizeSteps({ free: 1 * GB, total: 0 }, 32768)).toEqual([512, 1024, 2048, 4096, 32768])
    expect(sizeSteps(null, 4096).at(-1)).toBe(131072)
  })
})
