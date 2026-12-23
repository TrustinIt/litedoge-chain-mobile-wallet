# Store listing — LiteDoge-Chain Mobile Wallet 1.3.4

Copy the fields below into the store form. Character limits are checked for Google Play, AppForShare and Uptodown; shorten further only if a store asks.

## App facts

| Field | Value |
| --- | --- |
| App name (28 chars, max 30) | LiteDoge-Chain Mobile Wallet |
| Package name | `org.litedoge.pocket` |
| Version | 1.3.4 (versionCode 16) |
| APK file | `LiteDogePocket-release.apk` (1,243,015 bytes) |
| APK SHA-256 | `9c45d277e771d4b10a3027f5d1ee5d0b9c4659b6dc1a0e221f157691194e6036` |
| Signer certificate SHA-256 (release key) | `54d25bd14c75441c045b36546bb677d9570a5a3a976e8e8c719c4773c86a0649` |
| Signing | APK Signature Scheme v2 + v3, RSA 3072, key alias `upload`, valid until 10 May 2054 |
| Minimum Android | 7.0 (API 24) |
| Target SDK | 34 |
| Category | Finance (secondary: Tools / Utilities) |
| Price | Free |
| Contains ads | No |
| In-app purchases | No |
| Accounts / sign-in | None |
| Privacy policy URL | https://trustinit.github.io/litedoge-chain-mobile-wallet/privacy.html |
| Support URL / contact | https://github.com/TrustinIt/litedoge-chain-mobile-wallet/issues |
| Source code | https://github.com/TrustinIt/litedoge-chain-mobile-wallet |
| Download page | https://github.com/TrustinIt/litedoge-chain-mobile-wallet/releases/latest |
| Icon (512×512) | `public/icons/icon-512.png` |
| Feature graphic (1024×500) | `docs/feature-graphic.png` |
| Screenshots | Not made yet — capture 5–8 on a phone or emulator (see below) |

## App name (max 30)

```
LiteDoge-Chain Mobile Wallet
```

## Short description (max 80)

```
Self-custody LDOGE wallet with QR scan, light node and fingerprint lock.
```

(72 characters.)

## Full description (max 4000)

```
LiteDoge-Chain Mobile Wallet is a self-custody wallet for LiteDoge Chain (LDOGE). Your keys are made, encrypted and used on your phone only. No account, no sign-up and no RPC setup.

WHAT IT DOES
- Create a new wallet with a 12-word recovery phrase, or import a 12/24-word phrase or a WIF private key.
- Receive LDOGE with a QR code. Add an optional amount to the QR code.
- Send LDOGE with QR scan, an address book, coin control (pick or freeze coins) and an on-device signing check. Fee: 0.1 LDOGE per 1,000 bytes or part.
- Activity list with confirmations, pending and failed payments. Send a failed payment again with a higher fee.
- Encrypted backup file (AES-256-GCM, needs your wallet password) and restore from the welcome or unlock screen.
- Fingerprint unlock (Android 10 or newer; Face ID / Touch ID in the iPhone app source).
- Background sync with payment notifications (foreground service on Android).
- Auto-lock, lock when the app leaves the screen, and a screenshot block on Android.
- Explorer tab: read-only chain stats, latest transactions, and address or transaction lookup.
- LiteDoge tab: what LiteDoge is, how proof of stake works, a staking estimate calculator, official links and news.
- Optional USD value from CoinPaprika (off by default).
- Demo mode to try the app without a wallet.

CHAIN SOURCES (Settings > Chain source)
1. Chain service: reads balances and history, and broadcasts payments, through a chain-data service that runs a LiteDoge Core node.
2. Built-in light node (Android app; iPhone app source): connects to LiteDoge P2P peers on port 17014, downloads and checks headers and blocks, finds your coins and sends signed transactions to peers. The light node cannot fully check proof-of-stake blocks and trusts peers after a peer check. With one or two peers it cannot outvote a bad peer. For large payments, use your own chain service.
3. LiteDoge explorer (read-only): reads balances and activity from an eIquidus explorer (default http://172.76.92.138:60001). Sending is off in this mode.

PERMISSIONS
- Internet: connect to peers, the chain service or explorer, and CoinPaprika if you turn on USD value.
- Camera: scan QR codes for addresses and amounts only.
- Fingerprint / biometric: unlock the wallet.
- Notifications: tell you about incoming payments.
- Foreground service / data sync: keep background sync and payment alerts on.

PRIVACY
No accounts, no analytics, no ads. The app does not send your keys or password anywhere. Your wallet data stays on your device, except the public addresses and transactions the app sends to peers or to the service you choose. Privacy policy: https://trustinit.github.io/litedoge-chain-mobile-wallet/privacy.html

GOOD TO KNOW
- LiteDoge is a small community chain. Prices and third-party data may be wrong or unavailable. This is not financial advice. Demo coins have no value.
- Android 7.0 or newer. Package: org.litedoge.pocket. Version 1.3.4.
- Source code: https://github.com/TrustinIt/litedoge-chain-mobile-wallet
- The iPhone app source (ios/) has not been compiled or run by the developer. This download is the Android APK.

CONTACT
Questions, bug reports and privacy requests: https://github.com/TrustinIt/litedoge-chain-mobile-wallet/issues
```

## What's new / release notes (max 500)

```
First public release (1.3.4).
- Self-custody LDOGE wallet: create or import, encrypted backup, QR receive and scan, coin control.
- Built-in light node with header and block checks; a stopped scan now resumes at the last scanned block.
- Load peers from the explorer in Settings > LiteDoge peers.
- Chain service mode, read-only Explorer tab, fingerprint unlock, background sync alerts.
```

## Permissions and reasons (for the store review form)

| Permission | Type | Reason to give the reviewer |
| --- | --- | --- |
| `android.permission.INTERNET` | Normal | Connect to LiteDoge peers, the user's chain service or explorer, and the optional CoinPaprika price API. Core function of a wallet. |
| `android.permission.CAMERA` | Dangerous / runtime | Scans QR codes that hold a LiteDoge address and amount on the Send screen. Used only after the user taps Scan QR. No photos are taken, stored or uploaded. |
| `android.permission.USE_BIOMETRIC`, `android.permission.USE_FINGERPRINT` | Normal | Lets the user unlock the wallet with the system fingerprint prompt. The app never sees fingerprint data. The password always works as a fallback. Required by Android for the biometric prompt. |
| `android.permission.POST_NOTIFICATIONS` | Runtime (Android 13+) | Shows a notification when a new incoming payment is found by background sync. Asked only when the user turns on background sync and alerts. |
| `android.permission.FOREGROUND_SERVICE`, `android.permission.FOREGROUND_SERVICE_DATA_SYNC` | Normal | A foreground service with a visible notification keeps wallet sync alive in the background so incoming payments can be found and announced. Stops when the user turns background sync off. |

Declared non-required features: `android.hardware.camera`, `android.hardware.camera.autofocus` (`required="false"`). No ads ID, no location, no contacts, no storage permissions. `android:allowBackup="false"`. Cleartext HTTP is allowed only so the default LiteDoge explorer (`http://172.76.92.138:60001`) can be read; sending is off in explorer mode.

## Content rating notes (IARC questionnaire)

- Category: Finance / utility app.
- Violence, sexual content, nudity, profanity, drugs, alcohol, tobacco, gambling: No.
- User-generated content, chat, social features, sharing of location: No.
- Digital purchases, real-money gambling, crypto rewards/earnings: No. The app is a self-custody wallet; it shows chain data and a staking estimate calculator; it does not sell coins, run a lottery or pay rewards.
- Data collection: No personal data collected or shared by the developer (see privacy policy).
- Expected result: Everyone / PEGI 3 / ESRB Everyone. Answer the store's own questionnaire truthfully; if it asks about "financial transactions" or "cryptocurrency", answer Yes and point to the privacy policy and the self-custody description.

## Screenshots (still to make)

No screenshots exist in the repository yet. Stores usually ask for 3–8 phone screenshots (PNG/JPEG, 16:9 or 9:16, shortest side at least 720 px; AppForShare and Uptodown show them on the app page). Take them on a phone or emulator, with Demo mode and no real addresses or balances. Suggested set:

1. Home with demo balance and Send / Receive buttons.
2. Send screen with QR scan and address book.
3. Receive sheet with QR code.
4. Explorer tab with stats and latest transactions.
5. Settings with Chain source (light node) and Security cards.
6. LiteDoge tab with the staking estimate calculator.

Do not use real recovery phrases, keys or addresses in screenshots.

## Store-specific notes

- **AppForShare:** wants a release-signed APK (not a debug key), a privacy policy URL, category, content rating and a reason for each sensitive permission. The table above and the privacy URL cover those fields.
- **Uptodown:** free developer account and review. Needs the APK, app name, category, description, icon and at least one screenshot or feature graphic.
- **APKPure (optional):** free; asks for APK, icon, 3–5 screenshots, feature graphic and privacy URL; review takes about 3–7 working days.
