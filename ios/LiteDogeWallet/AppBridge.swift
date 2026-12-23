import Foundation
import LocalAuthentication
import Security
import UIKit
import UserNotifications
import WebKit

/// Handles the window.LiteDogeApp bridge: Face ID / Touch ID unlock, sharing, links,
/// notifications, background-sync time and screen privacy. It follows the same contract
/// as the Android NativeBridge, so the same web app runs without changes.
final class AppBridge: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private weak var host: WalletViewController?

    private let keychainService = "org.litedoge.pocket.biometric"
    private let keychainAccount = "wallet-password"
    private static let enabledKey = "litedoge.biometric.enabled"
    private let workQueue = DispatchQueue(label: "org.litedoge.pocket.bridge", qos: .userInitiated)
    private var promptOpen = false
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid

    struct DeviceState {
        let biometric: Bool
        let biometry: String
        let iosMajor: Int
        let enabled: Bool
    }

    static func deviceState() -> DeviceState {
        let context = LAContext()
        var error: NSError?
        let can = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        var biometry = "none"
        if can {
            switch context.biometryType {
            case .faceID: biometry = "face"
            case .touchID: biometry = "touch"
            default: biometry = "fingerprint"
            }
        }
        let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
        return DeviceState(
            biometric: can,
            biometry: biometry,
            iosMajor: major,
            enabled: UserDefaults.standard.bool(forKey: enabledKey)
        )
    }

    /// "Face ID" or "Touch ID" when the phone has it, else "biometric unlock".
    static func unlockLabel(_ state: DeviceState) -> String {
        if state.biometry == "face" { return "Face ID" }
        if state.biometry == "touch" { return "Touch ID" }
        return "biometric unlock"
    }

    func attach(webView: WKWebView, host: WalletViewController) {
        self.webView = webView
        self.host = host
    }

    // MARK: - Messages from JavaScript

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []
        switch method {
        case "biometricEnable":
            biometricEnable(password: args.first as? String ?? "")
        case "biometricUnlock":
            biometricUnlock()
        case "biometricDisable":
            biometricDisable()
        case "startBackgroundSync":
            startBackgroundSync()
        case "stopBackgroundSync":
            stopBackgroundSync()
        case "requestNotificationPermission":
            requestNotificationPermission()
        case "notify":
            notify(title: args.first as? String ?? "", body: args.count > 1 ? (args[1] as? String ?? "") : "")
        case "shareText":
            shareText(filename: args.first as? String ?? "litedoge-backup.txt", text: args.count > 1 ? (args[1] as? String ?? "") : "")
        case "openUrl":
            openUrl(args.first as? String ?? "")
        case "setSecureScreen":
            // iOS does not let an app block screenshots or screen recording. WalletViewController
            // always covers the wallet in the app switcher and on the lock screen.
            break
        case "httpGet":
            httpGet(eventType: args.first as? String ?? "", url: args.count > 1 ? (args[1] as? String ?? "") : "")
        default:
            break
        }
    }

    // MARK: - Face ID / Touch ID

    private func biometricEnable(password: String) {
        let state = AppBridge.deviceState()
        let label = AppBridge.unlockLabel(state)
        guard state.biometric else {
            emitBiometric("biometric-enabled", ok: false, value: nil, error: "\(label) is not set up on this iPhone. Set up Face ID or Touch ID in iPhone Settings, then try again.")
            return
        }
        guard !password.isEmpty else {
            emitBiometric("biometric-enabled", ok: false, value: nil, error: "Enter your wallet password.")
            return
        }
        workQueue.async { [weak self] in
            guard let self else { return }
            guard self.beginPrompt() else {
                self.emitBiometric("biometric-enabled", ok: false, value: nil, error: "A \(label) prompt is already open. Finish it and try again.")
                return
            }
            let context = LAContext()
            context.localizedCancelTitle = "Cancel"
            context.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: "Turn on \(label) unlock for your LiteDoge wallet") { success, error in
                self.workQueue.async {
                    if success {
                        let saved = self.savePassword(password)
                        self.endPrompt()
                        if saved {
                            UserDefaults.standard.set(true, forKey: AppBridge.enabledKey)
                            self.emitBiometric("biometric-enabled", ok: true, value: nil, error: nil)
                        } else {
                            self.emitBiometric("biometric-enabled", ok: false, value: nil, error: "\(label) unlock could not be saved on this iPhone. Try again.")
                        }
                    } else {
                        self.endPrompt()
                        self.emitBiometric("biometric-enabled", ok: false, value: nil, error: AppBridge.promptError(error, label: label))
                    }
                }
            }
        }
    }

    private func biometricUnlock() {
        let state = AppBridge.deviceState()
        let label = AppBridge.unlockLabel(state)
        guard state.biometric else {
            emitBiometric("biometric-unlock", ok: false, value: nil, error: "\(label) is not set up on this iPhone. Use your wallet password.")
            return
        }
        guard state.enabled else {
            emitBiometric("biometric-unlock", ok: false, value: nil, error: "\(label) unlock is off. Use your wallet password.")
            return
        }
        workQueue.async { [weak self] in
            guard let self else { return }
            guard self.beginPrompt() else {
                self.emitBiometric("biometric-unlock", ok: false, value: nil, error: "A \(label) prompt is already open. Finish it and try again.")
                return
            }
            let context = LAContext()
            context.localizedCancelTitle = "Use Password"
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: self.keychainService,
                kSecAttrAccount as String: self.keychainAccount,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
                kSecUseAuthenticationContext as String: context,
            ]
            var item: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &item)
            self.endPrompt()
            if status == errSecSuccess, let data = item as? Data, let password = String(data: data, encoding: .utf8) {
                self.emitBiometric("biometric-unlock", ok: true, value: password, error: nil)
                return
            }
            if status == errSecItemNotFound {
                // Face ID / Touch ID enrollment changed, or the item was removed:
                // the saved password is no longer valid. Turn the option off.
                self.clearPassword()
                UserDefaults.standard.set(false, forKey: AppBridge.enabledKey)
                self.emitBiometric("biometric-unlock", ok: false, value: nil, error: "\(label) unlock is no longer valid on this iPhone. Use your wallet password, then turn it on again.")
                return
            }
            if status == errSecUserCanceled {
                self.emitBiometric("biometric-unlock", ok: false, value: nil, error: "Use your wallet password.")
                return
            }
            self.emitBiometric("biometric-unlock", ok: false, value: nil, error: "\(label) unlock failed. Use your wallet password.")
        }
    }

    private func biometricDisable() {
        workQueue.async { [weak self] in
            guard let self else { return }
            self.clearPassword()
            UserDefaults.standard.set(false, forKey: AppBridge.enabledKey)
            self.emitEvent("biometric-disabled", payload: ["ok": true])
        }
    }

    private func beginPrompt() -> Bool {
        if promptOpen { return false }
        promptOpen = true
        return true
    }

    private func endPrompt() {
        promptOpen = false
    }

    /// Saves the wallet password behind Face ID / Touch ID. The item is readable only with the
    /// current biometric enrollment and only while the iPhone is unlocked. It never leaves the phone.
    private func savePassword(_ password: String) -> Bool {
        guard let data = password.data(using: .utf8) else { return false }
        clearPassword()
        var accessError: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            .biometryCurrentSet,
            &accessError
        ) else {
            return false
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
            kSecAttrAccessControl as String: access,
            kSecValueData as String: data,
        ]
        return SecItemAdd(query as CFDictionary, nil) == errSecSuccess
    }

    private func clearPassword() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
        SecItemDelete(query as CFDictionary)
    }

    private static func promptError(_ error: Error?, label: String) -> String {
        guard let laError = error as? LAError else {
            return "\(label) failed. Try again or use your wallet password."
        }
        switch laError.code {
        case .userCancel, .systemCancel, .appCancel:
            return "\(label) was cancelled. Try again or use your wallet password."
        case .userFallback:
            return "Use your wallet password."
        case .biometryNotEnrolled:
            return "\(label) is not set up on this iPhone. Set it up in iPhone Settings, then try again."
        case .biometryLockout:
            return "\(label) is locked after too many attempts. Unlock your iPhone with your passcode, then try again."
        case .biometryNotAvailable:
            return "\(label) is not available on this iPhone."
        case .passcodeNotSet:
            return "Set an iPhone passcode first, then try again."
        default:
            return "\(label) failed. Try again or use your wallet password."
        }
    }

    // MARK: - Explorer reads

    /// Read-only GET for the read-only Explorer tab. URLSession does not apply the browser CORS
    /// rule, so an explorer that sends no CORS headers still works in the app. Plain http://
    /// addresses stay on the WKWebView fetch path on iPhone (App Transport Security).
    private func httpGet(eventType: String, url raw: String) {
        guard !eventType.isEmpty else { return }
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http" else {
            emitEvent(eventType, payload: ["ok": false, "error": "The explorer address must start with http:// or https://."])
            return
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
        request.httpMethod = "GET"
        request.setValue("application/json, text/plain, */*", forHTTPHeaderField: "Accept")
        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            guard let self else { return }
            if let urlError = error as? URLError {
                if urlError.code == .timedOut {
                    self.emitEvent(eventType, payload: ["ok": false, "error": "The explorer did not answer in time.", "timedOut": true])
                    return
                }
                let certErrors: [URLError.Code] = [
                    .serverCertificateUntrusted,
                    .serverCertificateHasBadDate,
                    .serverCertificateNotYetValid,
                    .serverCertificateHasUnknownRoot,
                ]
                if certErrors.contains(urlError.code) {
                    self.emitEvent(eventType, payload: ["ok": false, "error": "The explorer HTTPS connection failed. Check the address and its certificate."])
                    return
                }
            }
            guard error == nil, let http = response as? HTTPURLResponse else {
                self.emitEvent(eventType, payload: ["ok": false, "error": "Cannot reach the explorer. Check the address and your connection."])
                return
            }
            let body = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            self.emitEvent(eventType, payload: ["ok": true, "status": http.statusCode, "body": body])
        }.resume()
    }

    // MARK: - Events to JavaScript

    private func emitBiometric(_ type: String, ok: Bool, value: String?, error: String?) {
        var payload: [String: Any] = ["ok": ok]
        if ok {
            if let value { payload["value"] = value }
        } else {
            payload["error"] = error ?? "Unlock failed. Use your wallet password."
        }
        guard let payloadData = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let payloadJSON = String(data: payloadData, encoding: .utf8),
              let argsData = try? JSONSerialization.data(withJSONObject: [type, payloadJSON], options: []),
              let argsJSON = String(data: argsData, encoding: .utf8) else { return }
        var script = ""
        if type == "biometric-enabled" && ok {
            script += "window.__litedogeSetBioEnabled && window.__litedogeSetBioEnabled(true); "
        } else {
            script += "window.__litedogeClearBioPending && window.__litedogeClearBioPending(); "
        }
        script += "window.__litedogeApp && window.__litedogeApp.onEvent(\(argsJSON)[0], \(argsJSON)[1]);"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    private func emitEvent(_ type: String, payload: [String: Any]) {
        guard let payloadData = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let payloadJSON = String(data: payloadData, encoding: .utf8),
              let argsData = try? JSONSerialization.data(withJSONObject: [type, payloadJSON], options: []),
              let argsJSON = String(data: argsData, encoding: .utf8) else { return }
        let script = "window.__litedogeApp && window.__litedogeApp.onEvent(\(argsJSON)[0], \(argsJSON)[1]);"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }

    // MARK: - Background sync

    /// iPhone gives an app only a short time (about 30 seconds) after it leaves the screen.
    /// This keeps sync alive for that time and stops when the system takes the time back.
    /// Long background sync needs Android or a chain service on a computer.
    private func startBackgroundSync() {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard self.backgroundTask == .invalid else { return }
            self.backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "LiteDoge sync") { [weak self] in
                self?.endBackgroundTask()
            }
        }
    }

    private func stopBackgroundSync() {
        DispatchQueue.main.async { [weak self] in
            self?.endBackgroundTask()
        }
    }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        UIApplication.shared.endBackgroundTask(backgroundTask)
        backgroundTask = .invalid
    }

    // MARK: - Notifications, sharing, links

    private func requestNotificationPermission() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    private func notify(title: String, body: String) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "LiteDoge wallet" : title
        content.body = body
        content.sound = .default
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }

    private func shareText(filename: String, text: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self, let host = self.host else { return }
            let cleaned = filename
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: ":", with: "_")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let name = cleaned.isEmpty ? "litedoge-backup.txt" : cleaned
            let url = FileManager.default.temporaryDirectory.appendingPathComponent(name)
            do {
                try text.write(to: url, atomically: true, encoding: .utf8)
            } catch {
                return
            }
            let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
            if let popover = sheet.popoverPresentationController {
                popover.sourceView = host.view
                popover.sourceRect = CGRect(x: host.view.bounds.midX, y: host.view.bounds.midY, width: 0, height: 0)
                popover.permittedArrowDirections = []
            }
            host.present(sheet, animated: true)
        }
    }

    private func openUrl(_ raw: String) {
        guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else { return }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
        }
    }
}
