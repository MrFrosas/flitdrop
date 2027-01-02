<div align="center">

<a href="https://flitdrop.com"><img src="site/assets/icon.svg" width="88" alt="Flitdrop logo"></a>

# Flitdrop

**The AirDrop that works across every device.**<br>
Send photos, files and copied text between iPhone, Android, Windows, Mac and Linux.<br>
Nothing to install on the phone. End-to-end encrypted. No account.

[![Windows](https://img.shields.io/badge/Windows-Download-1458f5?style=for-the-badge&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0iI2ZmZiI%2BPHBhdGggZD0iTTAgMGgxMS40djExLjRIMHpNMTIuNiAwSDI0djExLjRIMTIuNnpNMCAxMi42aDExLjRWMjRIMHpNMTIuNiAxMi42SDI0VjI0SDEyLjZ6Ii8%2BPC9zdmc%2B)](https://github.com/MrFrosas/flitdrop/releases/latest)
[![Mac](https://img.shields.io/badge/Mac-Download-1458f5?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/MrFrosas/flitdrop/releases/latest)
[![Linux](https://img.shields.io/badge/Linux-Download-1458f5?style=for-the-badge&logo=linux&logoColor=white)](https://github.com/MrFrosas/flitdrop/releases/latest)
[![Android](https://img.shields.io/badge/Android-APK-1458f5?style=for-the-badge&logo=android&logoColor=white)](https://github.com/MrFrosas/flitdrop/releases/latest)

[Website](https://flitdrop.com) · [Microsoft Store](https://apps.microsoft.com/detail/XPDCK4DDN3LK69) · [What's new](https://github.com/MrFrosas/flitdrop/releases) · [Français](README.fr.md)

[![Latest release](https://img.shields.io/github/v/release/MrFrosas/flitdrop?color=1458f5)](https://github.com/MrFrosas/flitdrop/releases/latest)
![Downloads](https://img.shields.io/github/downloads/MrFrosas/flitdrop/total?color=1458f5)
[![Stars](https://img.shields.io/github/stars/MrFrosas/flitdrop?color=1458f5)](https://github.com/MrFrosas/flitdrop/stargazers)

<br>

<img src="site/assets/app/en/app-devices.webp" width="860" alt="Flitdrop on a computer: pick a device, drop a file">

</div>

## How it works

1. **Install Flitdrop on your computer.** Windows, Mac or Linux.
2. **Scan the QR code with your phone.** Once. It stays paired.
3. **Send.** From the phone to the computer, and back.

Everything travels directly over your own Wi-Fi. No cloud, no server in the middle.

## What you can do

| | |
|---|---|
| 📷 **Photos and files, both ways** | Several at once, original quality, 8 GB per file by default (16 GB in Settings). A dropped connection resumes by itself. |
| 💻 **Computer to computer** | Windows, Mac and Linux find each other on the network. Files and whole folders, at full network speed. |
| 📋 **Copy here, paste there** | What you copy on the computer is ready on your other devices. From the phone, one tap. |
| 🕘 **Clipboard history** | Every text and image you copied, searchable, kept on your computer only. |
| 🖱️ **Right-click to send** | From Explorer on Windows and from Finder on Mac, without opening the app. |
| 🗂️ **Photos sorted by month** | Optional. Phone photos land in folders such as `2027-01`. |

<div align="center">
<img src="site/assets/app/en/app-history.webp" width="49%" alt="History of received photos and files"> <img src="site/assets/app/en/app-clip.webp" width="49%" alt="Searchable clipboard history">
</div>

## Flitdrop compared

| | **Flitdrop** | AirDrop | Quick Share | Phone Link | LocalSend |
|---|:---:|:---:|:---:|:---:|:---:|
| iPhone, Android, Windows, Mac and Linux | ✅ | ❌ | ❌ | ❌ | ✅ |
| iPhone to a Windows PC | ✅ | ❌ | ❌ | 🟡 ¹ | ✅ |
| Android to a Mac | ✅ | 🟡 ² | 🟡 ² | ❌ | ✅ |
| Nothing to install on the phone | ✅ | ✅ | ✅ | 🟡 ³ | ❌ |
| No account | ✅ | ✅ | ✅ | ❌ | ✅ |
| Copy here, paste there | ✅ | 🟡 ⁴ | ❌ | 🟡 ⁵ | ❌ |
| Free without limit | 🟡 ⁶ | ✅ | ✅ | ✅ | ✅ |
| Works with no Wi-Fi around | ❌ | ✅ | ✅ | 🟡 | ❌ |

<sub>Checked in January 2027. ¹ With the Link to Windows app on the iPhone. ² Only from some recent Android phones, with AirDrop open to everyone for 10 minutes. ³ Built into some Android phones, an app everywhere else. ⁴ Between Apple devices signed in to the same account. ⁵ With a few Android phones. ⁶ 10 files a day for free, unlimited with Pro. Names belong to their owners.</sub>

More detail: [Flitdrop and AirDrop](docs/comparatif-airdrop.md).

## Install

| System | How |
|---|---|
| **Windows 10, 11** | Run the signed [`.exe`](https://github.com/MrFrosas/flitdrop/releases/latest), or use the [Microsoft Store](https://apps.microsoft.com/detail/XPDCK4DDN3LK69). Updates itself. |
| **Mac** | Open the [`.dmg`](https://github.com/MrFrosas/flitdrop/releases/latest): `arm64` for Apple Silicon, `x64` for Intel. Signed and notarized by Apple. |
| **Ubuntu, Debian, Mint** | `sudo apt install ./Flitdrop-*.deb` |
| **Other Linux (x64)** | Make the `.AppImage` executable and run it. Updates itself. |
| **iPhone** | Nothing to install: scan the QR code. |
| **Android** | Nothing to install. An optional [`.apk`](https://github.com/MrFrosas/flitdrop/releases/latest) (Android 8+) adds Flitdrop to the Share menu. |

```powershell
winget install CCsGlobal.Flitdrop
```

```powershell
scoop bucket add flitdrop https://github.com/MrFrosas/scoop-flitdrop
scoop install flitdrop
```

<details>
<summary>Linux notes</summary>

- On Ubuntu 22.04 and later the AppImage may need `libfuse2` (`libfuse2t64` from 24.04). The `.deb` does not.
- Clipboard sync needs `wl-clipboard` (Wayland) or `xclip` (X11). The `.deb` installs them for you.
- The `.deb` does not update itself: install each new version the same way.

</details>

## Free, and Pro

Flitdrop is free: **10 files a day** and one device of each kind (one iPhone, one Android phone, one PC, one Mac). Texts never count.

[**Flitdrop Pro**](https://flitdrop.com/pro) removes the limits for **€5.99, once, for life**. No subscription, 5 computers, 14 days to try it first without a card.

## Private by design

- The key is exchanged through the QR code, never over the network, and every transfer is encrypted with XChaCha20-Poly1305.
- Files go straight from one device to the other. We never see them.
- Each device can be removed at any time from the app.

Read [the security model](docs/security.md), [the architecture](docs/architecture.md) and [what the app measures](docs/telemetry.md). Found a flaw? See [SECURITY.md](SECURITY.md).

## Good to know

- Both devices must be on the same network. Flitdrop does not send across the internet.
- A locked phone cannot receive from the browser: the file waits on the computer and arrives when you open Flitdrop again.
- Two phones can exchange files through the computer they are both paired with.
- On Mac, Flitdrop tells you about a new version and downloads it, then you drag it into Applications.

## Build it yourself

```bash
npm install
npm run dev        # local server and interfaces, port 47777
npm test
npm run desktop    # desktop app
```

Installers: `npm run dist:win`, `dist:mac` or `dist:linux:ci` with `-w @flitdrop/desktop`. The iPhone and Android apps are in [`apps/ios`](apps/ios) and [`apps/android`](apps/android).

## Help the project

⭐ **A star helps other people find Flitdrop.** Ideas and bugs are welcome in the [issues](https://github.com/MrFrosas/flitdrop/issues) or at contact@flitdrop.com. We read everything.

## License

The source is public under the [Functional Source License (FSL-1.1-ALv2)](LICENSE). You can read it, audit it and use it, including at work. You may not resell it or build a competing product from it. Each version becomes Apache 2.0 two years after its release.

<sub>AirDrop, iPhone and Mac are trademarks of Apple Inc. Flitdrop is an independent project, not affiliated with Apple, Google or Microsoft.</sub>
