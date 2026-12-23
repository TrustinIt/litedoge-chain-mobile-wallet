import UIKit
import WebKit

/// Hosts the wallet web app inside WKWebView. A small loopback HTTP server serves the
/// bundled www folder, so the page runs in a secure context (Web Crypto, localStorage, camera),
/// the same way the Android app serves its files from a local asset host.
final class WalletViewController: UIViewController, WKUIDelegate, WKNavigationDelegate {
    private static let background = UIColor(red: 0x17 / 255.0, green: 0x39 / 255.0, blue: 0x6A / 255.0, alpha: 1)

    private let server = LocalWebServer()
    private let appBridge = AppBridge()
    private let tcpBridge = TcpBridge()
    private var webView: WKWebView!
    private var privacyView: UIView!
    private var errorView: UIView?
    private var serverPort: UInt16?
    private var loadedOnce = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = WalletViewController.background
        overrideUserInterfaceStyle = .dark
        buildWebView()
        buildPrivacyOverlay()
        observeAppState()
        startServer()
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    // MARK: - Setup

    private func buildWebView() {
        let state = AppBridge.deviceState()
        let capabilities: [String: Any] = [
            "biometric": state.biometric,
            "sdk": state.iosMajor,
            "background": false,
            "platform": "ios",
            "biometry": state.biometry,
        ]

        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false

        let controller = WKUserContentController()
        controller.add(appBridge, name: "litedogeApp")
        controller.add(tcpBridge, name: "litedogeTcp")
        if let capsData = try? JSONSerialization.data(withJSONObject: capabilities, options: []),
           let capsJSON = String(data: capsData, encoding: .utf8) {
            controller.addUserScript(
                WKUserScript(
                    source: BridgeScript.app(capabilitiesJSON: capsJSON, biometricEnabled: state.enabled),
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                )
            )
            controller.addUserScript(
                WKUserScript(
                    source: BridgeScript.tcp(),
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true
                )
            )
        }
        configuration.userContentController = controller

        webView = WKWebView(frame: .zero, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.uiDelegate = self
        webView.navigationDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = WalletViewController.background
        webView.scrollView.backgroundColor = WalletViewController.background
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.keyboardDismissMode = .interactive
        webView.allowsBackForwardNavigationGestures = false
        webView.allowsLinkPreview = false
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        appBridge.attach(webView: webView, host: self)
        tcpBridge.attach(webView: webView)
    }

    /// Cover the wallet whenever the app leaves the foreground, so the app switcher
    /// thumbnail and the lock screen show only the logo. iOS does not let an app block
    /// screenshots or screen recording, so this is the protection the app provides.
    private func buildPrivacyOverlay() {
        let overlay = UIView(frame: view.bounds)
        overlay.backgroundColor = WalletViewController.background
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overlay.isHidden = true
        let emblem = UIImageView(image: UIImage(named: "LaunchLogo"))
        emblem.contentMode = .scaleAspectFit
        emblem.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(emblem)
        NSLayoutConstraint.activate([
            emblem.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            emblem.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
            emblem.widthAnchor.constraint(equalToConstant: 96),
            emblem.heightAnchor.constraint(equalToConstant: 96),
        ])
        view.addSubview(overlay)
        privacyView = overlay
    }

    private func observeAppState() {
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    @objc private func appWillResignActive() {
        guard let privacyView = privacyView else { return }
        privacyView.isHidden = false
        view.bringSubviewToFront(privacyView)
    }

    @objc private func appDidBecomeActive() {
        privacyView?.isHidden = true
    }

    // MARK: - Local server

    private func startServer() {
        server.start { [weak self] port in
            DispatchQueue.main.async {
                guard let self else { return }
                if let port {
                    self.serverPort = port
                    self.load(port: port)
                } else {
                    self.showLoadError("The local web server did not start. Close the app and open it again.")
                }
            }
        }
    }

    private func load(port: UInt16) {
        guard let url = URL(string: "http://127.0.0.1:\(port)/index.html") else { return }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
        request.setValue("LiteDogeWallet-iOS", forHTTPHeaderField: "X-LiteDoge-Client")
        webView.load(request)
    }

    private func showLoadError(_ message: String) {
        errorView?.removeFromSuperview()
        let container = UIView(frame: view.bounds)
        container.backgroundColor = WalletViewController.background
        container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        let label = UILabel()
        label.text = message
        label.textColor = UIColor(red: 1.0, green: 0.972, blue: 0.905, alpha: 1)
        label.font = .preferredFont(forTextStyle: .body)
        label.numberOfLines = 0
        label.textAlignment = .center
        let button = UIButton(type: .system)
        button.setTitle("Try again", for: .normal)
        button.setTitleColor(UIColor(red: 1.0, green: 0.85, blue: 0.35, alpha: 1), for: .normal)
        button.titleLabel?.font = .preferredFont(forTextStyle: .headline)
        button.addTarget(self, action: #selector(retryLoad), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, button])
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -32),
        ])
        view.addSubview(container)
        errorView = container
    }

    @objc private func retryLoad() {
        errorView?.removeFromSuperview()
        errorView = nil
        if let port = serverPort {
            load(port: port)
        } else {
            startServer()
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let scheme = url.scheme?.lowercased() ?? ""
        let host = url.host ?? ""
        if scheme == "http" && host == "127.0.0.1" {
            decisionHandler(.allow)
            return
        }
        // Everything else opens in Safari or the matching app, never inside the wallet.
        if scheme == "https" || scheme == "http" || scheme == "mailto" || scheme == "tel" {
            if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        loadedOnce = true
        errorView?.removeFromSuperview()
        errorView = nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reportNavigationError(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        reportNavigationError(error)
    }

    private func reportNavigationError(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        if nsError.domain == "WebKitErrorDomain" && nsError.code == 102 { return }
        if loadedOnce { return }
        showLoadError("The wallet page did not load. Close the app and open it again.")
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            let scheme = url.scheme?.lowercased() ?? ""
            if scheme == "https" || scheme == "http" {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
        return nil
    }

    /// The camera is used only for QR scanning inside the local wallet page.
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        decisionHandler(origin.host == "127.0.0.1" ? .grant : .deny)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }
}
