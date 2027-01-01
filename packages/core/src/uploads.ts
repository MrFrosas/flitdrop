import Busboy from 'busboy'
import fs from 'node:fs'
import path from 'node:path'
import { randomToken } from './crypto.js'
import type { Request } from 'express'
import { sanitizeFilename, reserveUniquePath } from './util.js'

export interface SavedFile {
  name: string
  path: string
  size: number
  mime?: string
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/quicktime': 'mov',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
}

function fallbackName(mime: string | undefined): string {
  const ext = (mime && EXT_BY_MIME[mime.toLowerCase()]) || 'bin'
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19)
  // suffixe aléatoire : deux fichiers sans nom, même mime, même requête, ne
  // doivent pas produire le même nom de base.
  return `recu-${stamp}-${randomToken(3)}.${ext}`
}

/** Reçoit un envoi multipart (Raccourci iOS ou interface PC) et écrit chaque
 *  fichier directement dans destDir sous un nom sûr et unique. */
export function saveMultipartFiles(req: Request, destDir: string, maxFileBytes: number): Promise<SavedFile[]> {
  fs.mkdirSync(destDir, { recursive: true })
  return new Promise((resolve, reject) => {
    let bb: ReturnType<typeof Busboy>
    try {
      // les navigateurs et iOS écrivent le nom du fichier en UTF-8 ; busboy le
      // lit en latin1 par défaut (« Été » arrivait en « ÃtÃ© »)
      bb = Busboy({ headers: req.headers, defParamCharset: 'utf8', limits: { fileSize: maxFileBytes, files: 20, fields: 10 } })
    } catch (e) {
      return reject(new Error('multipart invalide'))
    }
    // une place par fichier, dans l'ordre de la requête (pas dans l'ordre où
    // leurs écritures finissent) : quand la limite du jour n'en garde que
    // quelques-uns, ce sont les premiers envoyés
    const saved: (SavedFile | null)[] = []
    const pending: Promise<void>[] = []
    // écritures commencées, fichier en cours compris : tout est retiré si
    // l'envoi échoue, jamais un fichier tronqué qui passe pour arrivé
    const open = new Map<string, fs.WriteStream>()
    let errored = false
    let settled = false

    const fail = (err: Error & { code?: number }) => {
      if (errored || settled) return
      errored = true
      req.unpipe(bb)
      for (const [p, ws] of open) {
        // Windows refuse d'effacer un fichier encore ouvert : fermeture d'abord
        if (ws.closed) fs.unlink(p, () => {})
        else ws.once('close', () => fs.unlink(p, () => {})).destroy()
      }
      reject(err)
    }
    // wifi coupé, téléphone verrouillé, Raccourci annulé : la requête se
    // ferme avant la fin et busboy attendrait la suite pour toujours
    req.once('close', () => {
      if (!req.complete) fail(new Error('envoi interrompu'))
    })

    bb.on('file', (_field, stream, info) => {
      const rawName = typeof info.filename === 'string' ? info.filename : ''
      const name = rawName ? sanitizeFilename(rawName) : fallbackName(info.mimeType)
      const slot = saved.length
      saved.push(null)
      // réservation atomique : le nom est posé sur disque avant l'écriture, donc
      // deux parties du même nom dans la même requête ne se marchent pas dessus.
      let finalPath: string
      let ws: fs.WriteStream
      try {
        const reserved = reserveUniquePath(destDir, name)
        finalPath = reserved.path
        ws = fs.createWriteStream('', { fd: reserved.fd })
        open.set(finalPath, ws)
      } catch (e) {
        stream.resume()
        return fail(Object.assign(new Error('impossible d’écrire le fichier'), { code: 500 }))
      }
      let size = 0
      stream.on('data', (d: Buffer) => {
        size += d.length
      })
      stream.on('limit', () => {
        fail(Object.assign(new Error('fichier trop volumineux'), { code: 413 }))
      })
      const written = new Promise<void>((res, rej) => {
        stream.pipe(ws)
        ws.on('finish', () => {
          if (errored) return res()
          saved[slot] = { name: path.basename(finalPath), path: finalPath, size, mime: info.mimeType }
          res()
        })
        ws.on('error', rej)
      })
      // dit tout de suite : disque plein (busboy attendrait pour toujours un
      // fichier qui ne s'écrit plus), ou écriture encore en vol quand la
      // connexion tombe, qui échoue alors que plus personne ne l'attend
      written.catch((e: Error) => {
        stream.resume()
        fail(e)
      })
      pending.push(written)
    })
    bb.on('error', () => fail(new Error('flux multipart interrompu')))
    bb.on('close', () => {
      Promise.all(pending)
        .then(() => {
          if (errored) return
          settled = true
          resolve(saved.filter((f): f is SavedFile => f !== null))
        })
        .catch((e) => fail(e))
    })
    req.pipe(bb)
  })
}
