# LiteDoge on a Mac: wallet app + full node

This folder makes a Mac behave like the Windows LiteDoge 3.6.1.10 setup:

- **LiteDoge-Qt wallet** (the same desktop wallet as the Windows release, built for macOS)
- **litedoged**, the LiteDoge Core full node, started at login by `launchd`
- **The wallet chain service** (`server/index.mjs`) that gives the iPhone app, the Android app and the web page balances, history and sending next to your own node.

Everything here uses the official `3.6.1.10` macOS files from
[nerdlabs-dev/LDOGE-DEV-2 releases](https://github.com/nerdlabs-dev/LDOGE-DEV-2/releases/tag/3.6.1.10).
The scripts check the SHA-256 of each download before they install it.

> **Not checked on a Mac.** These scripts were written without a Mac to run them on. They pass a
> shell syntax check only. If a step fails, read the message, and see "If something goes wrong" below.

## 1. Install

Open Terminal in the project folder and run:

```bash
bash mac/install-litedoge-mac.sh
```

The script detects your chip (Apple silicon or Intel), then:

1. Downloads `LiteDoge-Qt-3.6.1.10-macos-<chip>.dmg` and `litedoged-3.6.1.10-macos-<chip>.zip`.
2. Checks both SHA-256 checksums.
3. Copies the wallet app to `/Applications` and removes the download quarantine flag.
4. Installs `litedoged` to `/usr/local/bin` (or `~/.local/bin` if that is not writable).
5. Writes `~/Library/Application Support/LiteDoge/litedoge.conf` with a random RPC password.
6. Installs `~/Library/LaunchAgents/com.litedoge.litedoged.plist` and starts the node now and at every login.
7. Writes `~/.config/litedoge/wallet-service.env` for the chain service.

The wallet app and the node use the same data folder, so they share one `wallet.dat` and one chain.

## 2. First run

1. Open **LiteDoge-Qt** from Applications. Let it sync. The first full sync takes a long time.
2. Check the node from Terminal:

   ```bash
   /usr/local/bin/litedoged -conf="$HOME/Library/Application Support/LiteDoge/litedoge.conf" getinfo
   ```

   `blocks` should catch up with `headers` from the network. `connections` should be above 0.
3. Use the wallet in LiteDoge-Qt: receive, send, and see your history, as on Windows.

## 3. Wallet chain service (for the iPhone app, Android app and web page)

Double-click `mac/run-wallet-service.command` (or run `bash mac/run-wallet-service.command`).
It reads `~/.config/litedoge/wallet-service.env`, then starts `server/index.mjs` on port 8787.
It prints the address to use:

- On the Mac: `http://127.0.0.1:8787`
- On a phone on the same Wi-Fi: `http://<your-mac-ip>:8787`

In the iPhone app or Android app open **Settings > Chain source > Chain service** and enter that
address. Keep the Terminal window open while a phone uses the service. Press Ctrl+C to stop it.

The service scans the chain through `litedoged` RPC and saves its index in `.data/index.sqlite`.
The first scan can take a while; progress shows in the app's Settings page.

If macOS asks "Do you want the application node to accept incoming network connections?", click
**Allow**. Phones on your Wi-Fi need it. The RPC port `17015` stays local (`rpcallowip=127.0.0.1`).

## 4. Everyday use

| Task | Command |
| --- | --- |
| Check the node | `launchctl print gui/$(id -u)/com.litedoge.litedoged \| head -n 20` |
| Stop the node | `launchctl bootout gui/$(id -u)/com.litedoge.litedoged` |
| Start the node | `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.litedoge.litedoged.plist` |
| Node log | `tail -f "$HOME/Library/Application Support/LiteDoge/debug.log"` |
| Node config | `open -e "$HOME/Library/Application Support/LiteDoge/litedoge.conf"` |
| Wallet data | `~/Library/Application Support/LiteDoge/` (`wallet.dat`, blocks, chain) |
| Remove the login start | `launchctl bootout gui/$(id -u)/com.litedoge.litedoged; rm ~/Library/LaunchAgents/com.litedoge.litedoged.plist` |

Back up `wallet.dat` (and your wallet password / recovery phrase) like any other wallet. The chain
and blocks can always be downloaded again.

## 5. Explorer (optional)

The read-only block explorer mode needs no node change and no RPC user; see the main
[README](../README.md#litedoge-explorer-mode-read-only). The eIquidus setup script in the
LDOGE-DEV-2 repository is written for Ubuntu, not macOS, so on a Mac use the explorer on a Linux
machine or VPS and enter its address under **Settings > Chain source > LiteDoge explorer**.

## 6. If something goes wrong

- **"LiteDoge can't be opened because Apple cannot check it for malicious software"**: the installer
  removes the quarantine flag. If you copied the app by hand instead, run
  `xattr -dr com.apple.quarantine "/Applications/<app name>.app"` and open it again, or allow it
  under System Settings > Privacy & Security.
- **`litedoged` does not start**: read the last lines of
  `~/Library/Application Support/LiteDoge/debug.log` and `launchd.err.log` in the same folder.
  Common causes: another `litedoged` is already running, or the wallet app and the node disagree
  about the data folder. Both must use `~/Library/Application Support/LiteDoge`.
- **The chain service says the node is not connected**: check `LITEDOGE_RPC_URL`,
  `LITEDOGE_RPC_USER` and `LITEDOGE_RPC_PASSWORD` in `~/.config/litedoge/wallet-service.env`
  match `litedoge.conf`. Re-run `bash mac/install-litedoge-mac.sh` to rewrite the env file from the
  config (it keeps an existing `litedoge.conf`).
- **A phone cannot reach the service**: both must use the same Wi-Fi and the Mac firewall must
  allow incoming connections for `node`. Check the LAN address with `ipconfig getifaddr en0`.
- **`command not found: node`**: install Node.js 22 or newer (`brew install node` or nodejs.org).

## Files

| File | Use |
| --- | --- |
| `install-litedoge-mac.sh` | Download, verify and install the wallet app, `litedoged`, config and login agent. |
| `litedoge.conf.sample` | Node config template (`server=1`, local RPC, `txindex=1`, ports 17014/17015). |
| `com.litedoge.litedoged.plist` | launchd agent template (filled in by the installer). |
| `run-wallet-service.command` | Double-click launcher for the chain service next to your node. |
