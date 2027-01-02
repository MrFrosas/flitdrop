import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { NewsFeed, TIPS, dayKey, newsLink, pickNews, pickTip, type NewsContext } from '../src/notes.js'
import { t } from '../src/i18n.js'

const now = Date.parse('2027-01-10T12:00:00Z')
const c: NewsContext = { lang: 'fr', version: '0.8.4', plan: 'free', installedAt: '2026-10-01T00:00:00Z', platform: 'win32', seen: [], now }
const one = (x: object) => ({ news: [{ id: 'bonne-annee', from: '2027-01-01', until: '2027-02-01', text: { fr: { title: 'Bonne année', body: 'Merci.' }, en: { title: 'Happy new year' } }, ...x }] })

describe('mot de l’équipe', () => {
  it('dans la langue de la personne, anglais sinon', () => {
    expect(pickNews(one({}), c)).toEqual({ id: 'bonne-annee', title: 'Bonne année', body: 'Merci.' })
    expect(pickNews(one({}), { ...c, lang: 'de' })?.title).toBe('Happy new year')
  })
  it('une seule fois, et jamais hors de ses dates', () => {
    expect(pickNews(one({}), { ...c, seen: ['bonne-annee'] })).toBeNull()
    expect(pickNews(one({ until: '2027-01-05' }), c)).toBeNull()
    expect(pickNews(one({ from: '2027-01-20' }), c)).toBeNull()
    expect(pickNews(one({ until: undefined }), c)).toBeNull()
  })
  it('seulement aux personnes concernées', () => {
    expect(pickNews(one({ plan: 'pro' }), c)).toBeNull()
    expect(pickNews(one({ platform: 'darwin' }), c)).toBeNull()
    expect(pickNews(one({ minVersion: '0.9.0' }), c)).toBeNull()
    expect(pickNews(one({ before: '2026-09-01' }), c)).toBeNull()
    const offer = one({ do: 'pro', text: { fr: { title: 'Offre', label: 'Voir' } } })
    expect(pickNews(offer, c)?.do).toBe('pro')
    expect(pickNews(offer, { ...c, plan: 'pro' })).toBeNull()
  })
  it('un bouton ne mène que chez nous', () => {
    for (const bad of ['https://evil.com', 'http://flitdrop.com/x', 'https://flitdrop.com.evil.com/', 'javascript:alert(1)', 'https://github.com/MrFrosas/flitdropx'])
      expect(newsLink(bad), bad).toBe('')
    expect(newsLink('https://flitdrop.com/pro')).toBe('https://flitdrop.com/pro')
    const n = pickNews(one({ do: 'link', url: 'https://evil.com', text: { fr: { title: 'x', label: 'y' } } }), c)
    expect(n).toEqual({ id: 'bonne-annee', title: 'x', body: '' })
  })
  it('un fichier abîmé ne montre rien', () => {
    for (const bad of [null, 3, {}, { news: 'x' }, { news: [null, 1, { id: '<b>' }] }]) expect(pickNews(bad, c)).toBeNull()
  })
  it('lu deux fois par jour au plus, et une panne ne dit rien', async () => {
    let calls = 0
    const feed = new NewsFeed('https://x/', () => {}, (async () => (calls++, new Response('{"news":[]}'))) as typeof fetch)
    await feed.poll(now)
    await feed.poll(now + 3600_000)
    expect(calls).toBe(1)
    await feed.poll(now + 13 * 3600_000)
    expect(calls).toBe(2)
    await new NewsFeed('https://x/', () => {}, (async () => Promise.reject(new Error('hors ligne'))) as typeof fetch).poll(now)
  })
  it('le fichier publié est lisible par l’app, dans les trois langues', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../site/news.json'), 'utf8')) as { news: { id: string; from: string; installed?: string; minVersion?: string }[] }
    for (const n of raw.news)
      for (const lang of ['fr', 'en', 'de'] as const)
        expect(pickNews({ news: [n] }, { ...c, lang, version: '99.0.0', installedAt: '2020-01-01', now: Date.parse(n.from) + 1000 }), `${n.id} ${lang}`).toBeTruthy()
  })
})

describe('astuce du jour', () => {
  const all = Object.fromEntries(TIPS.map((x) => [x, true]))
  it('jamais deux fois la même', () => {
    expect(pickTip([], all)).toBe('panel')
    expect(pickTip(['tip-panel'], all)).toBe('peek')
    expect(pickTip(TIPS.map((x) => 'tip-' + x), all)).toBeNull()
  })
  it('seulement si elle sert ici', () => expect(pickTip([], { clip: true })).toBe('clip'))
  it('le jour suit l’heure locale', () => expect(dayKey(new Date(2027, 0, 2, 23, 59).getTime())).toBe('2027-01-02'))
  it('textes présents dans les trois langues', () => {
    for (const lang of ['fr', 'en', 'de'] as const)
      for (const x of TIPS) for (const k of ['title', 'body']) expect(t(lang, `tip.${x}.${k}`)).not.toBe(`tip.${x}.${k}`)
  })
})
