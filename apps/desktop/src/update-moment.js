// Quand poser une mise à jour déjà téléchargée, sans rien demander et sans rien
// interrompre. Fonction pure : testée dans packages/core/test/update-moment.test.ts
/**
 * @param {{enabled: boolean, asked: boolean, busy: boolean, visible: boolean, focused: boolean, idle: number}} s
 *   idle : secondes sans souris ni clavier sur l'ordinateur
 */
function mayInstall(s) {
  // un transfert passe avant tout, même demandé à la main
  if (s.busy) return false
  if (s.asked) return true
  if (!s.enabled) return false
  // fenêtre fermée : un court répit suffit (un clic droit en cours, par exemple)
  if (!s.visible) return s.idle >= 30
  // fenêtre ouverte : seulement si plus personne n'est là
  return !s.focused ? s.idle >= 300 : s.idle >= 900
}
module.exports = { mayInstall }
