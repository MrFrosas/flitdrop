import { describe, it, expect } from 'vitest'
import { secretKind } from '../src/secrets.js'

// valeurs inventées, assemblées ici : aucune vraie clé, et rien qui y ressemble
// dans le fichier lui-même
const r = (n: number, s = 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xYz') => s.repeat(Math.ceil(n / s.length)).slice(0, n)

describe('ce qui est masqué', () => {
  it('clés des services connus', () => {
    for (const k of ['sk-' + 'ant-api03-' + r(40), 'sk_' + 'live_' + r(24), 'gh' + 'p_' + r(36), 'AK' + 'IA' + 'ABCDEFGH12345678', 'AI' + 'za' + r(35), 'xox' + 'b-' + r(30), 'ey' + 'J' + r(20) + '.' + r(30) + '.' + r(40)])
      expect(secretKind(k), k).toBe('key')
  })
  it('clé privée, ligne .env, en-tête, suite au hasard', () => {
    expect(secretKind('-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\n' + r(70))).toBe('key')
    expect(secretKind('OPENAI_API_KEY=' + r(20))).toBe('key')
    expect(secretKind('PORT=3000\nDB_PASSWORD="' + r(12) + '"')).toBe('key')
    expect(secretKind('Bearer ' + r(40))).toBe('key')
    expect(secretKind(r(32))).toBe('key')
    expect(secretKind('9f86d081884c7d65' + '9a2feaa0c55ad015')).toBe('key')
  })
  it('mots de passe', () => {
    for (const k of ['Bonjour2024!', 'Xk9#mP2$qL', 'Tr0ub4dor3', 'aZ8-kQ2m-Lp9x-T4', 'mot de passe : chaton12', 'Password: hunter2']) expect(secretKind(k), k).toBe('password')
  })
  it('codes et cartes', () => {
    for (const k of ['482913', '482 913', 'G-482913']) expect(secretKind(k), k).toBe('code')
    expect(secretKind('4242 4242 4242 4242')).toBe('card')
    expect(secretKind('4242424242424242')).toBe('card')
  })
})

describe('ce qui reste lisible', () => {
  it('liens, adresses, phrases, fichiers, code', () => {
    for (const k of [
      'https://www.youtube.com/watch?v=q2eEXY3BzHU&pp=0gcJCfMIAYcqIYzv',
      'https://exemple.fr/reset?token=' + r(40),
      'www.flitdrop.com',
      'contact@flitdrop.com',
      'Rendez-vous à 14h30 au 26 rue des Ponts',
      'IMG_20250102_143012.HEIC',
      '/Users/moi/Documents/Facture2024.pdf',
      'C:\\Users\\Moi\\Photo1.png',
      'iPhone15Pro',
      'MacBookPro2024',
      'document.getElementById("a1")',
      'react@18.2.0',
      'projet-flitdrop-apple-android-2jan-version-finale',
      'claude-opus-5-6-20270102-preview',
      '356a192b7913b04c54574d18c28d46e6395428ab',
      '3f2504e0-4f89-11d3-9a0c-0305e82c3301',
      '0612345678',
      '+33 6 12 34 56 78',
      'FR7630006000011234567890189',
      '44470',
      '19,99 €',
      '12/03/2027',
      '#1458f5',
      'Bonjour',
      'BONJOUR',
      '',
      '   ',
    ])
      expect(secretKind(k), k).toBeNull()
  })
  it('un très long texte ne coûte rien', () => {
    const t0 = performance.now()
    expect(secretKind('a1B'.repeat(300_000))).toBeNull()
    expect(secretKind('1 '.repeat(1900))).toBeNull()
    expect(performance.now() - t0).toBeLessThan(200)
  })
})
