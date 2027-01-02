// Ce qu'un nom de fichier dit de son contenu. Partagé par la fenêtre et l'aperçu.
export function fileKind(name: string): { cls: string; ext: string } {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? ''
  const is = (l: string) => l.split(' ').includes(ext)
  const cls = is('jpg jpeg png gif webp heic heif avif bmp tif tiff dng svg')
    ? 'photo'
    : is('mp4 mov m4v avi mkv webm 3gp')
      ? 'video'
      : is('mp3 m4a aac wav flac ogg opus')
        ? 'audio'
        : is('pdf')
          ? 'pdf'
          : is('doc docx odt rtf txt md pages ppt pptx odp key')
            ? 'doc'
            : is('xls xlsx csv ods numbers')
              ? 'sheet'
              : is('zip rar 7z tar gz tgz bz2 xz')
                ? 'zip'
                : is('exe msi dmg pkg app apk ipa bat cmd ps1 sh deb appimage iso')
                  ? 'app'
                  : 'file'
  return { cls, ext }
}

// « IMG_4821.HEIC », « DSC0042.jpg », « 20270104_153012.jpg », un identifiant :
// un nom que personne ne lit
const MUTE = /^(?:(?:img|dsc|dscn|dscf|pxl|mvimg|vid|mov|gopr|dji|p|image|photo|video|whatsapp image|whatsapp video|signal|screenshot|screen_recording|rpreplay_final|fullsizerender|trim|received|facebook|snapchat|telegram)[\s_.-]*[\d\s_.:()a-z-]*|[\d\s_.:()-]{4,}|[0-9a-f]{8}-?[0-9a-f-]{20,})\.\w+$/i
const SHOT = /screen ?_?shot|capture d.?.cran|bildschirmfoto|screen_?recording|rpreplay/i

/** Une capture d'écran, d'après son nom. */
export const isShot = (name: string): boolean => SHOT.test(name)
/** Un nom donné par l'appareil photo, qui ne dit rien à personne. */
export const isMute = (name: string): boolean => /\d/.test(name) && !/[a-z\u00c0-\u017f]{5,}/i.test(name.replace(/^(?:mvimg|image|photo|video|whatsapp|signal|screenshot|screen|recording|rpreplay|final|fullsizerender|received|facebook|snapchat|telegram)+/gi, '').replace(/\.\w+$/, '').replace(/(?:image|video|recording|final|shot|whatsapp)/gi, '').replace(/[0-9a-f-]{20,}/gi, '')) && MUTE.test(name)
