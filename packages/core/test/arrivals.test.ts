import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ArrivalNotices, type Arrival } from '../src/host.js'

describe("notifications d'arrivée", () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())
  const setup = () => {
    const seen: Arrival[] = []
    let closed = 0
    const n = new ArrivalNotices({
      show: (a) => {
        seen.push(a)
        return () => void closed++
      },
    })
    const file = (name: string, deviceName = 'iPhone') => n.event('transfer-done', { deviceName, name, path: '/r/' + name })
    return { n, seen, file, closed: () => closed }
  }

  it('annonce un fichier seul', () => {
    const { seen, file } = setup()
    file('a.jpg')
    expect(seen).toHaveLength(0)
    vi.advanceTimersByTime(1300)
    expect(seen).toEqual([{ device: 'iPhone', files: [{ name: 'a.jpg', path: '/r/a.jpg' }], update: false }])
  })

  it('regroupe un lot, puis met à jour la même notification', () => {
    const { seen, file, closed } = setup()
    for (let i = 0; i < 20; i++) file(`${i}.jpg`)
    vi.advanceTimersByTime(1300)
    file('20.jpg')
    vi.advanceTimersByTime(1300)
    expect(seen.map((a) => [a.files.length, a.update])).toEqual([[20, false], [21, true]])
    expect(closed()).toBe(1)
  })

  it('sépare les appareils, les textes et les séries éloignées', () => {
    const { n, seen, file } = setup()
    file('a.jpg')
    file('b.jpg', 'PC du bureau')
    n.event('text-received', { deviceName: 'iPhone', text: ' Bonjour ', copied: true })
    vi.advanceTimersByTime(1300)
    vi.advanceTimersByTime(60_000)
    file('c.jpg')
    vi.advanceTimersByTime(1300)
    expect(seen.map((a) => [a.device, a.files.length, a.text?.preview])).toEqual([
      ['iPhone', 1, undefined],
      ['PC du bureau', 1, undefined],
      ['iPhone', 0, 'Bonjour'],
      ['iPhone', 1, undefined],
    ])
  })

  it('ignore ce qui est incomplet ou sans rapport', () => {
    const { n, seen } = setup()
    n.event('transfer-progress', { deviceName: 'iPhone', bytes: 1 })
    n.event('transfer-done', { name: 'x' })
    n.event('transfer-done', null)
    vi.advanceTimersByTime(5000)
    expect(seen).toHaveLength(0)
  })
})
