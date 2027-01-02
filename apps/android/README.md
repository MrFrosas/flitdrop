# Flitdrop pour Android

App native (Kotlin, Jetpack Compose), Android 8 et plus. Envoie et reçoit en direct avec l'ordinateur, chiffré, sans compte ni traceur.

## Construire

Il faut un JDK 21 et le SDK Android (`ANDROID_HOME`), plateforme 37.2.

```sh
./gradlew :app:testSiteDebugUnitTest :app:assembleSiteDebug
./gradlew :app:assembleSiteRelease :app:lintSiteRelease
./gradlew :app:bundlePlayRelease :app:lintPlayRelease
```

Deux éditions de la même app :

- **site** : `app/build/outputs/apk/site/release/app-site-release.apk`, à publier sous le nom `Flitdrop-X.Y.Z.apk`. Rien de Google dedans.
- **play** : `app/build/outputs/bundle/playRelease/app-play-release.aab`, pour Google Play. Elle vend Flitdrop Pro (produit `flitdrop_pro`, `src/play/PlayShop.kt`). En debug, un faux magasin sans argent (`src/playDebug`) permet d'essayer l'écran.

La signature release est lue hors du dépôt (voir `app/build.gradle.kts`). Ne jamais ajouter la clé ou son mot de passe ici.

## Se repérer

- `Sender.kt`, `SendService` : file d'envoi sur disque, morceaux chiffrés, reprise (`resume`).
- `Receiver.kt`, `ReceiveService.kt` : réception vers MediaStore, reprise (`dlresume`), option « Rester prêt à recevoir ».
- `ShareActivity.kt`, `Shortcuts.kt`, `ClipTile.kt` : menu Partager, partage direct, tuile du presse-papiers.
- `Pro.kt`, `ui/ProSheet.kt` : Flitdrop Pro. L'achat est confié à l'ordinateur relié, qui le fait vérifier par flitdrop.com (voir `docs/licence.md`).
- `Crypto.kt`, `Peer.kt`, `Linker.kt`, `Lan.kt`, `Nearby.kt` : protocole de `packages/core`.
- `ui/Kit.kt` : couleurs claires et de nuit, mêmes jetons que `apps/ios/Shared/Look.swift`.

## Tests de chiffrement

`CryptoTest.kt` compare l'app à des vecteurs produits par le code TypeScript. Pour les refaire après un changement du protocole, depuis `packages/core` :

```sh
node --import tsx ../../apps/android/outils/vecteurs.mts
```
