# Flitdrop pour Android

App native (Kotlin, Jetpack Compose), Android 8 et plus. Envoie et reçoit en direct avec l'ordinateur, chiffré, sans compte ni traceur.

## Construire

Il faut un JDK 21 et le SDK Android (`ANDROID_HOME`), plateforme 37.2.

```sh
./gradlew :app:testDebugUnitTest :app:assembleDebug
./gradlew :app:assembleRelease :app:lintRelease
```

- `app/build/outputs/apk/debug/app-debug.apk`
- `app/build/outputs/apk/release/app-release.apk`

La signature release est lue hors du dépôt (voir `app/build.gradle.kts`). Ne jamais ajouter la clé ou son mot de passe ici.

## Se repérer

- `Sender.kt`, `SendService` : file d'envoi sur disque, morceaux chiffrés, reprise (`resume`).
- `Receiver.kt`, `ReceiveService.kt` : réception vers MediaStore, reprise (`dlresume`), option « Rester prêt à recevoir ».
- `ShareActivity.kt`, `Shortcuts.kt`, `ClipTile.kt` : menu Partager, partage direct, tuile du presse-papiers.
- `Crypto.kt`, `Peer.kt`, `Linker.kt`, `Lan.kt`, `Nearby.kt` : protocole de `packages/core`.
- `ui/Kit.kt` : couleurs claires et de nuit, mêmes jetons que `apps/ios/Shared/Look.swift`.

## Tests de chiffrement

`CryptoTest.kt` compare l'app à des vecteurs produits par le code TypeScript. Pour les refaire après un changement du protocole, depuis `packages/core` :

```sh
node --import tsx ../../apps/android/outils/vecteurs.mts
```
