import { describe, it, expect } from 'vitest'
import { query, search, near, looksLikeCode, type Doc } from '../src/webclient/search.js'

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
    expect(performance.now() - t0).toBeLessThan(3000)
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

// Une vraie vie de Flitdrop : 60 éléments utiles noyés dans du bruit, et les
// phrases comme on les dit
describe('recherche en phrases', () => {
  const MB = 1024 * 1024
  const at = (days: number, h = 12, m = 0) => new Date(2027, 0, 6 - days, h, m).toISOString()
  const iphone = { device: 'iPhone de Thomas', place: 'phone', dir: 'in' } as const
  const here = { place: 'here', copied: true } as const
  const E = (id: string, text: string, sorts: Doc['sorts'], ts: string, more: Partial<Doc> = {}) => ({ id, text, sorts, ts, ...more })
  const all = [
    E('yt3', 'https://youtu.be/aaaaaaaaaaa Comment bien régler une guitare', ['youtube', 'video', 'link'], at(3, 21), here),
    E('yt20', 'https://youtu.be/bbbbbbbbbbb Documentaire sur les baleines', ['youtube', 'video', 'link'], at(20), here),
    E('lien3', 'https://www.leboncoin.fr/ad/velos/2901', ['link'], at(3, 10), here),
    E('lien0', 'https://www.marmiton.org/recettes/gratin', ['link'], at(0, 9), here),
    E('photo0', 'IMG_9001.HEIC', ['photo'], at(0, 8, 30), { ...iphone, size: 3 * MB }),
    E('photo1s', 'IMG_8990.HEIC', ['photo'], at(1, 20), { ...iphone, size: 2 * MB }),
    E('photo1m', 'IMG_8980.HEIC', ['photo'], at(1, 9), { ...iphone, size: 2 * MB }),
    E('photo9', 'IMG_8000.HEIC', ['photo'], at(9), { ...iphone, size: 9 * MB }),
    E('capt', 'Capture d’écran 2027-01-04.png', ['photo', 'shot'], at(2, 15), { ...iphone, size: MB }),
    E('film', 'vacances-corse.mp4', ['video'], at(15), { ...iphone, size: 1800 * MB }),
    E('clip', 'IMG_7000.MOV', ['video'], at(5), { ...iphone, size: 60 * MB }),
    E('fact', 'Rechnung_2026-12.pdf', ['pdf', 'doc'], at(12), { device: 'MacBook', place: 'computer', dir: 'in', size: MB }),
    E('bail', 'Contrat de location.pdf', ['pdf', 'doc'], at(40), { device: 'iPhone de Thomas', place: 'phone', dir: 'out', size: MB }),
    E('xls', 'Budget 2027.xlsx', ['sheet', 'doc'], at(4), { device: 'MacBook', place: 'computer', dir: 'out', size: MB }),
    E('num', 'Mathis : 06 12 34 56 78', ['text'], at(6), here),
    E('rue', '14 rue des Lilas, 75011 Paris', ['text'], at(7), here),
    E('code', 'const total = items.reduce((a, b) => a + b)', ['code', 'text'], at(1, 16), here),
    E('prix', 'Le devis final : 1 250 € TTC', ['text'], at(8), here),
    E('mail', 'contact@exemple.fr', ['email', 'text'], at(10), here),
    E('fichier', 'fichier-perdu.txt', ['doc'], at(30), { ...iphone, size: 10 }),
    ...Array.from({ length: 400 }, (_, i) => E('bruit' + i, `Remarque numéro ${i} sans intérêt`, ['text'], at(25 + (i % 200)), here)),
  ]
  const ask = (q: string) => {
    const r = search(q, all, (x) => x, now)
    return r && { ids: r.items.map((x) => x.id), exact: r.exact }
  }
  const only = (q: string, ...ids: string[]) => expect(ask(q)?.ids, q).toEqual(ids)

  it('la phrase de Thomas', () => {
    only('un lien YouTube que j’avais copié il y a à peu près 3 jours', 'yt3')
    only("retrouve moi le lien youtube que j'ai copié y a 3 jours stp", 'yt3')
    only('the youtube link I copied about three days ago', 'yt3')
    only('der YouTube-Link, den ich vor ungefähr drei Tagen kopiert habe', 'yt3')
  })
  it('les moments en plusieurs mots', () => {
    only('les photos d’hier soir', 'photo1s')
    only('photo hier matin', 'photo1m')
    only('la photo de ce matin', 'photo0')
    only('photos de la semaine dernière', 'photo9')
    only('photos from last week', 'photo9')
    only('avant-hier', 'capt')
    only('pdf fin décembre', 'fact')
    only('le pdf du 25 décembre', 'fact')
    only('dans les 4 derniers jours tableau', 'xls')
    only('vidéo il y a deux semaines', 'film')
    only('photo d’hier vers 20h', 'photo1s')
  })
  it('un mot dans un autre n’est pas ce mot', () => {
    expect(ask('hier')?.ids).not.toContain('fichier')
  })
  it('les idées et les synonymes', () => {
    only('un numéro de téléphone', 'num')
    only('la facture', 'fact')
    only('une recette', 'lien0')
    only('le prix du devis', 'prix')
    only('une adresse postale', 'rue')
    only('des lignes de code', 'code')
    only('contrats', 'bail')
    only('capture d’écran', 'capt')
    only('une adresse mail', 'mail')
  })
  it('taille, ordre et nombre', () => {
    only('vidéos de plus de 1 go', 'film')
    only('la plus grosse vidéo', 'film', 'clip')
    only('les 2 dernières photos', 'photo0', 'photo1s')
    only('photos et vidéos plus de 8 mo', 'clip', 'photo9', 'film')
    only('photos sauf captures', 'photo0', 'photo1s', 'photo1m', 'photo9')
  })
  it('le sens et l’appareil', () => {
    only('le tableau envoyé au macbook', 'xls')
    only('pdf que le macbook m’a envoyé', 'fact')
    only('pdf reçu du macbook', 'fact')
  })
  it('une faute de frappe, même sur la sorte', () => {
    expect(ask('yotube guitare')?.ids).toEqual(['yt3'])
    expect(ask('marmitn')?.ids).toEqual(['lien0'])
  })
  it('rien d’exact : le plus proche, et c’est dit', () => {
    expect(ask('lien youtube cornemuse')).toEqual({ ids: ['yt3', 'yt20'], exact: false })
    expect(ask('facture edf')).toEqual({ ids: ['fact'], exact: false })
    // le moment est un peu faux
    expect(ask('tableau il y a 10 jours')).toEqual({ ids: ['xls'], exact: false })
    expect(ask('zzzzzz')).toEqual({ ids: [], exact: true })
    expect(ask('zzzzzz yyyyyyy')?.ids).toEqual([])
  })
  it('ne casse sur rien de bizarre', () => {
    for (const q of ['???', '((', '\\', '🎸', '*', '.', '+', 'le', '12:99', '99/99', 'il y a', 'sauf', 'x'.repeat(5000), 'photo et', 'plus de', '<script>', 'vor', '0 jours', 'il y a 999 ans']) expect(() => ask(q), q).not.toThrow()
  })
  it('reste immédiate sur 3 000 éléments', () => {
    const lot = Array.from({ length: 3000 }, (_, i) => D(`note ${i} ` + 'quelques mots ordinaires '.repeat(30), ['text'], i % 300, { copied: true }))
    search('préparation', lot, (x) => x, now)
    // temps de calcul, pas temps passé à attendre son tour sur une machine chargée
    const t0 = process.cpuUsage()
    for (const q of ['un lien youtube il y a 3 jours', 'facture edf', 'ordinaire', 'photo hier soir', 'introuvable']) search(q, lot, (x) => x, now)
    const spent = process.cpuUsage(t0)
    expect((spent.user + spent.system) / 1000 / 5).toBeLessThan(120)
  })
})
