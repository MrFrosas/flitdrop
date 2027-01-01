import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { MAC_PREFIX, macService, parseShareArgs, syncMacServices, windowsRegistryCalls, windowsSendToLinks } from '../src/shellmenu.js'

const evil = { id: 'abcd1234', name: '@x.dll,-1 "&calc" $(touch /tmp/x) <b>' }
const iphone = { id: 'Ab_c-1234', name: 'iPhone de Léa' }
const label = (n: string) => `Envoyer vers ${n}`

describe('clic droit Windows', () => {
  it('une commande par appareil, le nom n’y entre jamais', () => {
    const calls = windowsRegistryCalls([iphone, evil], 'C:\\Flitdrop\\Flitdrop.exe')
    const commands = calls.filter((c) => c[1]!.endsWith('\\command')).map((c) => c[c.indexOf('/d') + 1])
    expect(commands).toHaveLength(4)
    expect(new Set(commands)).toEqual(new Set(['"C:\\Flitdrop\\Flitdrop.exe" --to=Ab_c-1234 "%1"', '"C:\\Flitdrop\\Flitdrop.exe" --to=abcd1234 "%1"']))
    const verbs = calls.filter((c) => c.includes('MUIVerb')).map((c) => c[c.indexOf('/d') + 1]!)
    expect(verbs.some((v) => v.startsWith('@'))).toBe(false)
  })
  it('identifiant douteux ignoré ; liste vide : tout est retiré', () => {
    expect(windowsRegistryCalls([{ id: 'a" & calc', name: 'x' }], 'C:\\F.exe').every((c) => c[0] === 'delete')).toBe(true)
    expect(windowsRegistryCalls([], 'C:\\F.exe')).toHaveLength(2)
  })
  it('« Envoyer vers » : noms de fichier valides et uniques', () => {
    const l = windowsSendToLinks([{ id: 'aaaa', name: 'PC: salon/1' }, { id: 'bbbb', name: 'iPhone' }, { id: 'cccc', name: 'iPhone' }])
    expect(l.map((x) => x.file)).toEqual(['PC salon 1 (Flitdrop).lnk', 'iPhone (Flitdrop).lnk', 'iPhone 2 (Flitdrop).lnk'])
  })
})

describe('clic droit macOS', () => {
  it('paquets valides, mis à jour, et les autres services ne bougent pas', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-svc-'))
    fs.mkdirSync(path.join(dir, 'Autre.workflow'))
    expect(syncMacServices(dir, [iphone, evil], "/Applications/L'app.app", label)).toBe(true)
    expect(syncMacServices(dir, [iphone, evil], "/Applications/L'app.app", label)).toBe(false)
    const made = fs.readdirSync(dir).filter((f) => f.startsWith(MAC_PREFIX))
    expect(made).toHaveLength(2)
    if (process.platform === 'darwin')
      for (const f of made) for (const x of ['Info.plist', 'document.wflow']) execFileSync('plutil', ['-lint', path.join(dir, f, 'Contents', x)])
    syncMacServices(dir, [], '/A.app', label)
    expect(fs.readdirSync(dir)).toEqual(['Autre.workflow'])
    fs.rmSync(dir, { recursive: true })
  })
  it('le nom n’entre pas dans le script', () => {
    expect(macService(evil, label(evil.name), '/A.app').flow).not.toMatch(/calc|touch/)
  })
})

describe('arguments du clic droit', () => {
  it('fichiers, dossiers complets et appareil ; jamais « . »', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-arg-'))
    const f = path.join(d, 'a.txt')
    fs.writeFileSync(f, 'x')
    expect(parseShareArgs(['exe', '--to=Ab_c-1234', '--hidden', '.', f, d, '/nexiste/pas'])).toEqual({ to: 'Ab_c-1234', paths: [f, d] })
    expect(parseShareArgs(['exe', '--to=a b', d], d)).toEqual({ to: undefined, paths: [] })
    fs.rmSync(d, { recursive: true })
  })
})
