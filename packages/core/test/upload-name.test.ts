import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import express from 'express'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { saveMultipartFiles } from '../src/uploads.js'

describe('nom des fichiers déposés dans la fenêtre', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flitdrop-nom-'))
  let server: Server
  let url = ''
  beforeAll(async () => {
    const app = express()
    app.post('/', async (req, res) => res.json(await saveMultipartFiles(req, dir, 1e6)))
    await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  afterAll(() => {
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  it.each(['Été à Brest.txt', '日本の写真.png', 'Fête 🎉.pdf'])('%s garde son nom', async (name) => {
    const f = new FormData()
    f.append('file', new File(['x'], name))
    const [saved] = (await (await fetch(url, { method: 'POST', body: f })).json()) as { name: string }[]
    expect(saved!.name.normalize('NFC')).toBe(name.normalize('NFC'))
  })
})
