# LiteDoge Wallet for iPhone (iOS app)

A native iPhone app (Swift, UIKit + WKWebView) that runs the same LiteDoge-Chain Mobile Wallet web
app as the Android app and the web page, inside a secure local origin with native bridges for
Face ID / Touch ID, peer sockets, explorer reads, sharing, links and notifications.

> **Not compiled or tested yet.** This project was written in a Linux cloud workspace without
> macOS, Xcode or a Swift compiler. No part of it has been built, signed or run on an iPhone or in
> the Simulator. A GitHub Actions workflow builds it for the Simulator on a macOS runner
> ([`.github/workflows/ios-build.yml`](../.github/workflows/ios-build.yml)); push the project to
> GitHub (or start the workflow by hand) to catch compiler errors without a Mac. Expect to fix
> small compiler messages on the first run.

## What the app does

- Runs the built web app (`www/`, copied from `dist/` by `npm run ios:sync`) in `WKWebView`.
- `LocalWebServer.swift` serves `www/` on `http://127.0.0.1:47821/` (fixed port, loopback only).
  A loopback HTTP address counts as a secure context, so Web Crypto, `localStorage`, the camera and
  the service-worker-free app shell work as on the web page. The HTML is the same release as `dist/`.
- `BridgeScript.swift` injects `window.LiteDogeApp` and `window.LiteDogeNative` before the page
  loads. They match the Android bridges, so the web app code is the same on both phones:
  - `AppBridge.swift`: Face ID / Touch ID unlock (LocalAuthentication + Keychain,
    `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` + `.biometryCurrentSet`; the password never
    leaves the Keychain and is removed when the enrolment changes), share sheet for backup files,
    opening links in Safari, local notifications for incoming payments, short background-sync time,
    hiding the wallet in the app switcher, and read-only explorer GET with `URLSession` (no browser
    CORS rule; `https://` explorer addresses only, plain `http://` stays on the web view path).
  - `TcpBridge.swift`: TCP sockets to LiteDoge peers (`NWConnection`), so the **built-in light
    node** connects directly to peers on port 17014, like on Android.
- Same features as Android: create or import a wallet, restore from backup file, send and receive
  LDOGE, coin control, address book, encrypted vault, dark blue and gold theme.
- Chain source modes: built-in light node, chain service address (for example the Mac service
  from `mac/run-wallet-service.command`), or LiteDoge explorer (read-only).

## Limits on iPhone (iOS rules, not bugs)

| Android feature | On iPhone |
| --- | --- |
| Long background sync (foreground service) | iPhone gives about 30 seconds after the app leaves the screen. Sync runs while the app is open; background sync stops when iOS takes the time back. For 24/7 watching, connect the app to a chain service on a computer (Mac mini, Linux VPS). |
| Block screenshots and recording (`FLAG_SECURE`) | iOS apps cannot block screenshots or screen recording. The wallet is covered in the app switcher and on the lock screen. Do not show secrets while recording or sharing the screen. |
| Fingerprint unlock | Face ID or Touch ID via LocalAuthentication and Keychain. Settings text, button and diagnostics say "Face ID" or "Touch ID" on iOS. |
| Full node on the phone | Not possible on iOS: a full node is a desktop daemon (`litedoged`), and iOS does not allow background daemons. Use the light node in the app, or a chain service on a computer (see `mac/`). |

## Build on a Mac

Needs macOS 13 or newer, Xcode 15 or newer, Node.js 22 or newer.

**Option A: Xcode**

1. From the project root run `npm ci && npm run build && npm run ios:sync`.
2. Open `ios/LiteDogeWallet.xcodeproj` in Xcode.
3. Select the `LiteDogeWallet` target > Signing & Capabilities > choose your Team. Change the
   bundle identifier (`org.litedoge.pocket`) if another team already uses it.
4. Connect an iPhone (or pick a Simulator) and press Run. The first run on a real iPhone needs
   Developer Mode on the phone (Settings > Privacy & Security > Developer Mode) and a trusted
   computer. A free Apple ID signs the app for 7 days; a paid Apple Developer account signs it for
   a year and can use TestFlight.

**Option B: Terminal**

```bash
npm run build:ios              # web build + sync + xcodebuild for the iPhone Simulator (no team needed)
bash scripts/build-ios.sh device   # builds for iPhone; set your team in Xcode first
```

`build:ios` runs `scripts/ios-sync-web.mjs`, which copies `dist/` into `ios/LiteDogeWallet/www/`.
The Xcode project also has a build phase that does the same copy when `dist/` exists, so a plain
Xcode Run uses the latest web build.

**Option C: GitHub Actions (no Mac needed)**

Push the project to GitHub. The workflow `.github/workflows/ios-build.yml` runs on every push,
pull request and manual start. It uses a `macos-15` runner with Node.js 22, installs the web
dependencies, and runs `bash scripts/build-ios.sh` (Simulator build, no signing). It also checks
the Mac helper scripts with `bash -n` and the plist files with `plutil -lint`. Open the run log to
see Xcode errors. The workflow has not been run yet; the first run may show compiler messages.

## Files

| File | Use |
| --- | --- |
| `LiteDogeWallet.xcodeproj` | Xcode project (target `LiteDogeWallet`, iOS 15.0+, iPhone only, portrait). |
| `LiteDogeWallet/AppDelegate.swift` | App start, notification banners while open. |
| `LiteDogeWallet/SceneDelegate.swift` | Window with dark blue background and `WalletViewController`. |
| `LiteDogeWallet/WalletViewController.swift` | Web view, local server start, navigation rules, camera permission, privacy cover. |
| `LiteDogeWallet/LocalWebServer.swift` | Loopback HTTP server for `www/`. |
| `LiteDogeWallet/AppBridge.swift` | `window.LiteDogeApp` bridge (Face ID / Touch ID, share, links, notices, background time, explorer GET). |
| `LiteDogeWallet/TcpBridge.swift` | `window.LiteDogeNative` TCP bridge for the light node. |
| `LiteDogeWallet/BridgeScript.swift` | JavaScript shims injected at document start. |
| `LiteDogeWallet/Info.plist` | Bundle settings, camera / Face ID / local network usage text. |
| `LiteDogeWallet/Assets.xcassets` | App icon (1024), launch logo and `#17396a` launch background. |
| `LiteDogeWallet/www` | Built web app (generated; do not edit by hand). |
| `../scripts/build-ios.sh`, `../scripts/ios-sync-web.mjs` | Mac build and web-sync scripts. |
| [`../.github/workflows/ios-build.yml`](../.github/workflows/ios-build.yml) | GitHub Actions workflow: Simulator build on macOS, script and plist checks. |

## Notes for App Store or TestFlight

- Version: `1.3.4` (build 16), same release as the web app and Android app.
- `ITSAppUsesNonExemptEncryption` is `false`: the app uses only standard HTTPS/TLS and Apple
  crypto through Web Crypto and Keychain.
- `NSAllowsArbitraryLoadsInWebContent` and `NSAllowsLocalNetworking` are on because users may
  enter their own `http://` chain service or explorer address (including LAN IP addresses), as the
  Android app allows. Only the web view gets this exception; remove it if you only ship `https://`
  services. The explorer GET bridge uses `URLSession` only for `https://` addresses; plain `http://`
  explorer addresses stay on the web view fetch path because URLSession uses App Transport Security. A plain `NSAllowsArbitraryLoads` key is ignored on iOS 10 and later when a specific key
  such as `NSAllowsLocalNetworking` is present, so it is not used here.
- Wallet apps are reviewed as finance apps. You need your own Apple Developer account, privacy
  policy URL and support URL for the store listing. No store listing is included here.
