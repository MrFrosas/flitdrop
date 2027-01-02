import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import * as core from '../src/server.js'

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'apps', 'desktop')

// main.cjs se tait quand une fonction du cœur manque : les notifications
// d'arrivée sont restées muettes de la 0.8.0 à la 0.8.3 pour cette raison
it('tout ce que l’app de bureau demande au cœur est bien exporté', () => {
  const code = fs.readFileSync(path.join(desktop, 'main.cjs'), 'utf8').replace(/\/\/.*$/gm, '')
  const used = new Set([...code.matchAll(/\b(?:host|bundle)\.([A-Za-z_]+)/g)].map((m) => m[1]!))
  expect(used.size).toBeGreaterThan(10)
  expect([...used].filter((name) => !(name in core))).toEqual([])
})

// l'icône du Mac était absente de l'app installée : un trou dans la barre
it('chaque image de build/ utilisée par l’app est empaquetée', () => {
  const code = fs.readFileSync(path.join(desktop, 'main.cjs'), 'utf8')
  const packed = fs.readFileSync(path.join(desktop, 'electron-builder.yml'), 'utf8').split(/\r?\n/)
  const images = new Set([...code.matchAll(/'([\w@]+\.(?:png|ico))'/g)].map((m) => m[1]!))
  expect(images.has('trayTemplate.png')).toBe(true)
  for (const f of [...images, 'trayTemplate@2x.png']) expect(packed).toContain(`  - build/${f}`)
})
