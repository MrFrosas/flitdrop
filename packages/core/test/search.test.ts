import { describe, it, expect } from 'vitest'
import { query, near, looksLikeCode, type Doc } from '../src/webclient/search.js'

const now = new Date(2027, 0, 6, 15).getTime() // mercredi
const ago = (days: number) => new Date(2027, 0, 6 - days, 12).toISOString()
const D = (text: string, sorts: Doc['sorts'], days = 0, more: Partial<Doc> = {}): Doc => ({ text, sorts, ts: ago(days), ...more })
const docs = {
  photo: D('IMG_4821.jpg', ['photo'], 0, { device: 'iPhone de Thomas', dir: 'in' }),
  facture: D('Facture électricité.pdf', ['doc', 'pdf'], 1, { device: 'Galaxy S25', dir: 'in' }),
  video: D('https://youtu.be/dQw4w9WgXcQ Never Gonna Give You Up', ['link', 'youtube', 'video'], 2, { dir: 'out' }),
  code: D('const total = items.reduce((a, b) => a + b)', ['code'], 9),
  texte: D('Rendez-vous jeudi à 14 h, 12 rue des Lilas', ['text'], 20),
}
const find = (q: string) => {
  const m = query(q, now)
  return m ? Object.entries(docs).filter(([, d]) => m(d)).map(([k]) => k) : null
}

describe('recherche dans l’historique', () => {
  it('ne filtre rien quand rien n’est demandé', () => {
    expect(find('')).toBeNull()
    expect(find('  ')).toBeNull()
  })
  it('ignore accents, casse, petits mots et une faute de frappe', () => {
    expect(find('ELECTRICITE')).toEqual(['facture'])
    expect(find('la facture de')).toEqual(['facture'])
    expect(find('factrue')).toEqual(['facture'])
    expect(find('factur')).toEqual(['facture'])
    expect(find('zzzzzz')).toEqual([])
  })
  it('comprend la sorte, dans les trois langues', () => {
    expect(find('photo')).toEqual(['photo'])
    expect(find('bilder')).toEqual(['photo'])
    expect(find('youtube')).toEqual(['video'])
    expect(find('lien')).toEqual(['video'])
    expect(find('code')).toEqual(['code'])
    expect(find('pdf')).toEqual(['facture'])
  })
  it('comprend le moment, l’appareil et le sens', () => {
    expect(find('hier')).toEqual(['facture'])
    expect(find('aujourd’hui')).toEqual(['photo'])
    expect(find("aujourd'hui")).toEqual(['photo'])
    expect(find('gestern')).toEqual(['facture'])
    expect(find('lundi')).toEqual(['video'])
    expect(find('janvier')).toEqual(['photo', 'facture', 'video'])
    expect(find('iphone')).toEqual(['photo'])
    expect(find('envoyé')).toEqual(['video'])
  })
  it('combine tous les mots', () => {
    expect(find('facture reçue hier galaxy')).toEqual(['facture'])
    expect(find('photo hier')).toEqual([])
    expect(find('vidéo never gonna')).toEqual(['video'])
  })
  it('reste rapide sur de très longs textes', () => {
    const long = Array.from({ length: 800 }, (_, i) => D('mot '.repeat(250_000) + i, ['text']))
    const m = query('introuvable', now)!
    const t0 = performance.now()
    expect(long.filter(m)).toEqual([])
    expect(performance.now() - t0).toBeLessThan(1500)
  })
  it('près : une seule différence', () => {
    expect(near('chat', 'chta')).toBe(true)
    expect(near('chat', 'chats')).toBe(true)
    expect(near('chat', 'chien')).toBe(false)
  })
  it('reconnaît du code sur une ligne, sans prendre une phrase pour du code', () => {
    for (const c of ['const total = items.reduce((a, b) => a + b.price, 0);', 'npm install flitdrop', 'SELECT * FROM users', '<p>Bonjour</p>', 'def f(x):\n  return x', '{"a": 1}', '.a { color: red; }'])
      expect(looksLikeCode(c), c).toBe(true)
    for (const c of ['Bonjour (merci) ;\nà demain = super', 'Let me know if that works', 'Rendez-vous jeudi (14 h)\n12 rue des Lilas', 'class of 2027', 'Import duties from China', 'Il reste 3 < 5 places ; viens'])
      expect(looksLikeCode(c), c).toBe(false)
  })
})
