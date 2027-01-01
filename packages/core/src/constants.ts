export const PRODUCT_NAME = 'Flitdrop'
// injectée depuis packages/core/package.json au build (esbuild define). En dev
// (tsx, sans build) on retombe sur une valeur neutre.
declare const __FLITDROP_VERSION__: string | undefined
export const VERSION: string = typeof __FLITDROP_VERSION__ !== 'undefined' ? __FLITDROP_VERSION__ : '0.0.0-dev'
export const PROTOCOL_TAG = 'wd1'
export const DEFAULT_PORT = 47777
export const CHUNK_SIZE = 8 * 1024 * 1024
// marge pour le nonce (24 o) + le tag Poly1305 (16 o)
export const MAX_CHUNK_BODY = CHUNK_SIZE + 64
export const PAYLOAD_MAX_AGE_MS = 2 * 60 * 1000
export const DEFAULT_MAX_FILE_MB = 8192
export const MAX_TEXT_BYTES = 1024 * 1024
export const OUTBOX_MAX_ITEMS = 50
export const MAX_ACTIVE_TRANSFERS_PER_DEVICE = 4
// sans nouvelles depuis ce délai, un transfert est mis en pause : la fenêtre ne
// le montre plus « en cours », mais ses morceaux restent sur le disque.
export const TRANSFER_IDLE_TIMEOUT_MS = 30 * 60 * 1000
// un transfert en pause garde ses morceaux pendant ce délai : le même fichier
// renvoyé (ou le même transfert repris) ne repart pas de zéro.
export const TRANSFER_KEEP_MS = 3 * 24 * 60 * 60 * 1000
// un QR d'appairage non scanné expire vite : la fenêtre où une photo du QR
// serait exploitable reste minimale (le vrai téléphone scanne en quelques sec).
export const PENDING_PAIRING_TTL_MS = 3 * 60 * 1000
// hygiène : on oublie automatiquement un appareil appairé resté inactif au-delà
// de ce délai (évite l'accumulation d'anciens appairages sur une machine).
export const DEVICE_MAX_IDLE_MS = 60 * 24 * 60 * 60 * 1000
// Windows : QR d'appairage visible depuis ce délai sans qu'aucun téléphone ait
// ouvert la page du PC : une vérification du pare-feu (firewall.ts).
export const FIREWALL_CHECK_AFTER_MS = 45 * 1000
