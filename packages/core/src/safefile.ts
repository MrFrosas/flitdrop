// Écriture d'un fichier de réglages sans jamais le laisser à moitié écrit.
//
// Écrire directement dans config.json ou devices.json le vide d'abord : un PC
// éteint (ou une app tuée) à cet instant laissait un fichier vide, et Flitdrop
// se croyait neuf au lancement suivant (nouvelle identité, tous les téléphones
// à appairer de nouveau). On écrit donc à côté, on force l'écriture sur le
// disque, puis on remplace d'un coup. La version d'avant reste en .bak.
import fs from 'node:fs'

const MODE = 0o600

export function writeFileSafe(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.new`
  try {
    const fd = fs.openSync(tmp, 'w', MODE)
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    // copie de secours : seulement d'une version encore lisible
    try {
      JSON.parse(fs.readFileSync(file, 'utf8'))
      fs.copyFileSync(file, `${file}.bak`)
    } catch {
      // premier enregistrement, ou fichier abîmé : la copie d'avant reste
    }
    fs.renameSync(tmp, file)
  } catch {
    // Windows : un antivirus tient parfois le fichier ouvert et refuse le
    // remplacement. L'écriture directe reste mieux que de perdre le réglage.
    try {
      fs.unlinkSync(tmp)
    } catch {
      // pas créé
    }
    fs.writeFileSync(file, data, { mode: MODE })
  }
}

/** Contenu JSON du fichier, sinon de sa copie de secours, sinon undefined. */
export function readJsonSafe(file: string): unknown {
  for (const f of [file, `${file}.bak`]) {
    try {
      const v: unknown = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (v && typeof v === 'object') return v
    } catch {
      // absent ou abîmé : la copie suivante
    }
  }
  return undefined
}
