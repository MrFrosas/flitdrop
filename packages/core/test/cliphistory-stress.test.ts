import { afterAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ClipHistory, CLIP_MAX_ITEMS } from '../src/cliphistory.js'
import type { Config } from '../src/config.js'
import { search, type Doc } from '../src/webclient/search.js'

// Le pire cas annoncé par la jauge : 3000 copies, longs textes et images
// compris. Limites larges (le CI est lent), mais sans commune mesure avec ce
// que donnerait un historique réécrit en entier à chaque copie.
const homes: string[] = []
const fresh = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-stress-'))
  homes.push(d)
  return d
}
afterAll(() => homes.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const cfg = { clipHistoryEnabled: true, clipHistoryMaxItems: CLIP_MAX_ITEMS, clipHistoryMaxDays: 90 } as Config
const W = 'facture réunion adresse contrat lilas mardi budget photo projet client devis livraison'.split(' ')
const phrase = (i: number, n: number) => Array.from({ length: n }, (_, k) => W[(i * 7 + k * 3) % W.length]).join(' ') + ' ' + i

describe('presse-papiers : 3000 copies', () => {
  it('ajoute, range, relit et cherche sans peiner', async () => {
    const home = fresh()
    const h = new ClipHistory(home)
    const t0 = performance.now()
    for (let i = 0; i < 3200; i++) {
      if (i % 20 === 0) h.addImage(randomBytes(30_000), 'data:image/jpeg;base64,' + randomBytes(6000).toString('base64'), 800, 600 + i, 'pc', cfg, 'raw:' + i)
      else h.add(phrase(i, i % 50 === 1 ? 2000 : 12), i % 3 ? 'pc' : 'iPhone', cfg)
    }
    const adding = (performance.now() - t0) / 3200
    expect(h.size()).toBe(CLIP_MAX_ITEMS)
    expect(adding).toBeLessThan(6)
    await h.flush()
    // l'index reste léger : ni images ni longs textes dedans
    expect(fs.statSync(path.join(home, 'cliphistory.json')).size).toBeLessThan(4_000_000)

    const t1 = performance.now()
    const again = new ClipHistory(home)
    expect(again.size()).toBe(CLIP_MAX_ITEMS)
    expect(performance.now() - t1).toBeLessThan(1500)
    // les fichiers des copies parties sont effacés, pas un de plus
    await new Promise((r) => setTimeout(r, 300))
    expect(fs.readdirSync(path.join(home, 'clipimg')).filter((f) => f.endsWith('.mini')).length).toBe(again.list(CLIP_MAX_ITEMS, () => 'x').filter((e) => e.kind === 'image').length)

    const all = again.list(CLIP_MAX_ITEMS, (id) => '/t/' + id)
    const docs = new Map<object, Doc>(all.map((e) => [e, { ts: e.ts, text: e.text, sorts: e.kind === 'image' ? ['photo'] : ['text'], copied: true }]))
    const doc = (e: object) => docs.get(e)!
    search('préparation', all, doc)
    const times = ['la facture du client de tout à l’heure', 'budjet livraison', 'une image copiée aujourd’hui', 'contrat lilas mardi 2998'].map((q) => {
      const t = performance.now()
      const r = search(q, all, doc)
      expect(r!.items.length).toBeGreaterThan(0)
      return performance.now() - t
    })
    console.log(`ajout ${adding.toFixed(2)} ms, recherches ${times.map((x) => x.toFixed(0)).join(' / ')} ms`)
    expect(Math.max(...times)).toBeLessThan(900)
  }, 60_000)

  it('un index coupé en plein milieu ne perd pas le reste de l’app', async () => {
    const home = fresh()
    const h = new ClipHistory(home)
    for (let i = 0; i < 50; i++) h.add(phrase(i, 5), 'pc', cfg)
    await h.flush()
    const f = path.join(home, 'cliphistory.json')
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 900))
    const again = new ClipHistory(home)
    expect(again.add('après la coupure', 'pc', cfg)).not.toBeNull()
    await again.flush()
    expect(new ClipHistory(home).list()[0]!.text).toBe('après la coupure')
  })
})
