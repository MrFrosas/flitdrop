// Dossier envoyé : réuni dans un seul fichier .zip, sans compression (les
// photos, vidéos et PDF ne se compressent presque plus, et rien ne ralentit
// l'envoi). Lisible d'un double-clic sous Windows et macOS, et dans Fichiers
// sur iPhone. ZIP64 dès qu'un fichier ou l'ensemble dépasse 4 Go.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const MAX32 = 0xffffffff
/** Garde-fou : un disque entier envoyé par erreur. */
export const MAX_FOLDER_FILES = 20_000

const TABLE = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  TABLE[n] = c >>> 0
}
const nativeCrc = (zlib as unknown as { crc32?: (d: Buffer, v?: number) => number }).crc32
export function crc32(buf: Buffer, prev = 0): number {
  if (nativeCrc) return nativeCrc(buf, prev)
  let c = ~prev >>> 0
  for (const b of buf) c = (TABLE[(c ^ b) & 0xff]! ^ (c >>> 8)) >>> 0
  return ~c >>> 0
}

interface Entry {
  name: string
  full: string
  size: number
  mtime: Date
}

/** Fichiers du dossier, sous-dossiers compris. Les raccourcis (liens) ne sont
 *  pas suivis : ils mèneraient hors du dossier choisi, ou en rond. */
export async function listFolder(dir: string): Promise<Entry[]> {
  const root = path.basename(path.resolve(dir))
  const out: Entry[] = []
  const walk = async (d: string, rel: string): Promise<void> => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      if (e.name === '.DS_Store' || e.name === 'Thumbs.db' || e.name === 'desktop.ini') continue
      const full = path.join(d, e.name)
      const name = `${rel}/${e.name}`
      if (e.isDirectory()) await walk(full, name)
      else if (e.isFile()) {
        const st = await fs.promises.stat(full)
        out.push({ name, full, size: st.size, mtime: st.mtime })
        if (out.length > MAX_FOLDER_FILES) throw new Error('folderTooBig')
      }
    }
  }
  await walk(dir, root)
  return out
}

function dosTime(d: Date): [number, number] {
  const y = Math.min(2107, Math.max(1980, d.getFullYear()))
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()]
}

/** Écrit `dir` dans `outFile`. Rend la taille du .zip. */
export async function zipFolder(dir: string, outFile: string): Promise<number> {
  const entries = await listFolder(dir)
  if (entries.length === 0) throw new Error('folderEmpty')
  const out = await fs.promises.open(outFile, 'w')
  let pos = 0
  const put = async (b: Buffer): Promise<void> => {
    await out.writeFile(b)
    pos += b.length
  }
  const central: Buffer[] = []
  try {
    for (const e of entries) {
      const name = Buffer.from(e.name, 'utf8')
      const [time, date] = dosTime(e.mtime)
      const offset = pos
      // tailles et somme après les données (bit 3) : un seul passage de
      // lecture. ZIP64 annoncé dès l'en-tête pour les très gros fichiers.
      const big = e.size >= MAX32 - 1024 * 1024
      const extra = Buffer.alloc(big ? 20 : 0)
      if (big) {
        extra.writeUInt16LE(1, 0)
        extra.writeUInt16LE(16, 2)
      }
      const h = Buffer.alloc(30)
      h.writeUInt32LE(0x04034b50, 0)
      h.writeUInt16LE(big ? 45 : 20, 4)
      h.writeUInt16LE(0x0808, 6)
      h.writeUInt16LE(0, 8)
      h.writeUInt16LE(time, 10)
      h.writeUInt16LE(date, 12)
      if (big) {
        h.writeUInt32LE(MAX32, 18)
        h.writeUInt32LE(MAX32, 22)
      }
      h.writeUInt16LE(name.length, 26)
      h.writeUInt16LE(extra.length, 28)
      await put(Buffer.concat([h, name, extra]))
      let crc = 0
      let size = 0
      for await (const c of fs.createReadStream(e.full, { highWaterMark: 1024 * 1024 })) {
        const b = c as Buffer
        crc = crc32(b, crc)
        size += b.length
        await put(b)
      }
      // un fichier qui a grandi au-delà de 4 Go pendant la lecture
      if (!big && size >= MAX32) throw new Error('folderChanged')
      const d = Buffer.alloc(big ? 24 : 16)
      d.writeUInt32LE(0x08074b50, 0)
      d.writeUInt32LE(crc, 4)
      if (big) {
        d.writeBigUInt64LE(BigInt(size), 8)
        d.writeBigUInt64LE(BigInt(size), 16)
      } else {
        d.writeUInt32LE(size, 8)
        d.writeUInt32LE(size, 12)
      }
      await put(d)

      const far = offset >= MAX32
      const z: Buffer[] = []
      if (big) {
        const s = Buffer.alloc(16)
        s.writeBigUInt64LE(BigInt(size), 0)
        s.writeBigUInt64LE(BigInt(size), 8)
        z.push(s)
      }
      if (far) {
        const o = Buffer.alloc(8)
        o.writeBigUInt64LE(BigInt(offset), 0)
        z.push(o)
      }
      const zb = Buffer.concat(z)
      const zh = Buffer.alloc(zb.length ? 4 : 0)
      if (zb.length) {
        zh.writeUInt16LE(1, 0)
        zh.writeUInt16LE(zb.length, 2)
      }
      const c = Buffer.alloc(46)
      c.writeUInt32LE(0x02014b50, 0)
      c.writeUInt16LE(45, 4)
      c.writeUInt16LE(big || far ? 45 : 20, 6)
      c.writeUInt16LE(0x0808, 8)
      c.writeUInt16LE(0, 10)
      c.writeUInt16LE(time, 12)
      c.writeUInt16LE(date, 14)
      c.writeUInt32LE(crc, 16)
      c.writeUInt32LE(big ? MAX32 : size, 20)
      c.writeUInt32LE(big ? MAX32 : size, 24)
      c.writeUInt16LE(name.length, 28)
      c.writeUInt16LE(zh.length + zb.length, 30)
      c.writeUInt32LE(far ? MAX32 : offset, 42)
      central.push(Buffer.concat([c, name, zh, zb]))
    }
    const cdStart = pos
    for (const c of central) await put(c)
    const cdSize = pos - cdStart
    const n = central.length
    if (cdStart >= MAX32 || cdSize >= MAX32 || n >= 0xffff) {
      const end64 = pos
      const e64 = Buffer.alloc(56)
      e64.writeUInt32LE(0x06064b50, 0)
      e64.writeBigUInt64LE(44n, 4)
      e64.writeUInt16LE(45, 12)
      e64.writeUInt16LE(45, 14)
      e64.writeBigUInt64LE(BigInt(n), 24)
      e64.writeBigUInt64LE(BigInt(n), 32)
      e64.writeBigUInt64LE(BigInt(cdSize), 40)
      e64.writeBigUInt64LE(BigInt(cdStart), 48)
      const loc = Buffer.alloc(20)
      loc.writeUInt32LE(0x07064b50, 0)
      loc.writeBigUInt64LE(BigInt(end64), 8)
      loc.writeUInt32LE(1, 16)
      await put(Buffer.concat([e64, loc]))
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(Math.min(n, 0xffff), 8)
    end.writeUInt16LE(Math.min(n, 0xffff), 10)
    end.writeUInt32LE(Math.min(cdSize, MAX32), 12)
    end.writeUInt32LE(Math.min(cdStart, MAX32), 16)
    await put(end)
    return pos
  } finally {
    await out.close()
  }
}
