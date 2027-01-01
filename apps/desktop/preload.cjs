// Pont minimal entre la fenêtre et l'app : envoyer ce qui vient d'être déposé.
// La page ne donne que les objets File d'un vrai dépôt ou d'un vrai choix ;
// Electron en tire le chemin. Un dossier passe aussi.
const { contextBridge, ipcRenderer, webUtils } = require('electron')

contextBridge.exposeInMainWorld('flitdropHost', {
  share: (files, to) => {
    const paths = []
    for (const f of Array.from(files)) {
      try {
        const p = webUtils.getPathForFile(f)
        if (p) paths.push(p)
      } catch {
        // objet sans fichier sur le disque
      }
    }
    return paths.length === 0 ? Promise.resolve(-1) : ipcRenderer.invoke('flitdrop:share', paths, to)
  },
})
