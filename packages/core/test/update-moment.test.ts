import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'

const { mayInstall } = createRequire(import.meta.url)('../../../apps/desktop/src/update-moment.js') as { mayInstall: (s: object) => boolean }
const s = { enabled: true, asked: false, busy: false, visible: false, focused: false, idle: 60 }

describe('mise à jour : le bon moment', () => {
  it('fenêtre fermée, ordinateur au repos : tout de suite', () => {
    expect(mayInstall(s)).toBe(true)
    expect(mayInstall({ ...s, idle: 5 })).toBe(false)
  })
  it('jamais pendant un transfert, même demandé', () => {
    expect(mayInstall({ ...s, busy: true })).toBe(false)
    expect(mayInstall({ ...s, busy: true, asked: true })).toBe(false)
  })
  it('fenêtre ouverte : pas sous les yeux de quelqu’un', () => {
    expect(mayInstall({ ...s, visible: true, focused: true, idle: 120 })).toBe(false)
    expect(mayInstall({ ...s, visible: true, idle: 120 })).toBe(false)
    expect(mayInstall({ ...s, visible: true, idle: 400 })).toBe(true)
    expect(mayInstall({ ...s, visible: true, focused: true, idle: 1000 })).toBe(true)
  })
  it('réglage décoché : rien, sauf demande depuis le menu', () => {
    expect(mayInstall({ ...s, enabled: false, idle: 9999 })).toBe(false)
    expect(mayInstall({ ...s, enabled: false, asked: true })).toBe(true)
  })
})
