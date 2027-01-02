import { describe, it, expect } from 'vitest'
import { fileKind, isMute, isShot } from '../src/webclient/files.js'

describe('noms de fichiers', () => {
  it('reconnaît un nom qui ne dit rien', () => {
    for (const n of ['IMG_4821.HEIC', 'IMG_0001 (2).jpg', 'DSC_0042.jpg', '20270104_153012.jpg', 'PXL_20270104_101112123.jpg', 'VID-20270104-WA0003.mp4', 'WhatsApp Image 2027-01-04 at 15.30.12.jpeg', 'E3B0C442-98FC-1C14-9AFB-F4C8996FB924.png', 'FullSizeRender 3.jpg', 'DJI_0123.MP4'])
      expect(isMute(n), n).toBe(true)
    for (const n of ['vacances-corse.mp4', 'Facture 2026-12.pdf', 'Photo de classe 2026.jpg', 'plan maison v2.png', 'Budget 2027.xlsx', 'image mariage 12.jpg', 'Flitdrop-0.8.1.dmg'])
      expect(isMute(n), n).toBe(false)
  })
  it('reconnaît une capture d’écran', () => {
    for (const n of ['Capture d’écran 2027-01-04 à 10.11.12.png', 'Screenshot_20270104.png', 'Bildschirmfoto 2027-01-04.png', 'RPReplay_Final1700000000.mp4']) expect(isShot(n), n).toBe(true)
    expect(isShot('IMG_1.png')).toBe(false)
    expect(fileKind('a.HEIC').cls).toBe('photo')
  })
})
