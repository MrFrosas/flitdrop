import { describe, expect, it } from 'vitest'
import { iconHash, iconLink } from '../src/webclient/onboarding.js'

// L'icône de l'écran d'accueil d'un iPhone ne reçoit que l'adresse de la page.
type P = { id: string; keyB64: string; instanceId?: string }
const p: P = { id: 'abcdefghijkl', keyB64: 'k'.repeat(43), instanceId: 'pc1' }
const parse = (raw: string): P | null => {
  const [id, keyB64, instanceId] = raw.split('.')
  return id && keyB64 ? { id, keyB64, instanceId } : null
}
const base = { hash: iconHash(p), standalone: true, stored: null, forgotten: null, parse }

describe('lien porté par l’icône', () => {
  it('première ouverture de l’icône : déjà reliée', () => {
    expect(iconLink<P>(base)).toEqual({ isLink: true, pairing: p })
  })
  it('l’icône reliée autrement depuis garde son appairage', () => {
    const own = { ...p, id: 'autreautre12' }
    expect(iconLink<P>({ ...base, stored: own }).pairing).toBe(own)
  })
  it('adresse envoyée à quelqu’un : son navigateur ne se relie pas', () => {
    expect(iconLink<P>({ ...base, standalone: false })).toEqual({ isLink: true, pairing: null })
  })
  it('« Oublier cet ordinateur » dans l’icône : elle ne se relie pas toute seule', () => {
    expect(iconLink<P>({ ...base, forgotten: p.id }).pairing).toBeNull()
  })
  it('un QR code normal n’est pas concerné', () => {
    expect(iconLink<P>({ ...base, hash: `#${p.id}.${p.keyB64}` }).isLink).toBe(false)
  })
  it('mémoire effacée par Safari : la page retrouvée se relie seule, sur ce téléphone seulement', () => {
    const hash = iconHash(p, '393x852@3')
    const wiped = { ...base, hash, standalone: false }
    expect(iconLink<P>({ ...wiped, screen: '393x852@3' }).pairing).toEqual(p)
    expect(iconLink<P>({ ...wiped, screen: '430x932@3' }).pairing).toBeNull()
    expect(iconLink<P>({ ...wiped, screen: '393x852@3', forgotten: p.id }).pairing).toBeNull()
    expect(iconLink<P>({ ...wiped, standalone: true, screen: '' }).pairing).toEqual(p)
  })
})
