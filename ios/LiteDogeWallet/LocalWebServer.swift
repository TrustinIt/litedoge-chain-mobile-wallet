import Foundation
import Network

/// Serves the bundled www folder at http://127.0.0.1:<port>/ for WKWebView.
/// A loopback HTTP origin counts as a secure context, so Web Crypto, localStorage,
/// the camera and the injected bridges work exactly as they do in the Android app.
final class LocalWebServer {
    /// Fixed port, so localStorage (the encrypted vault and settings) stays on the same origin.
    static let preferredPort: UInt16 = 47821

    private let root: URL
    private let queue = DispatchQueue(label: "org.litedoge.pocket.webserver", qos: .userInitiated)
    private var listener: NWListener?

    init() {
        let www = Bundle.main.url(forResource: "www", withExtension: nil)
            ?? (Bundle.main.resourceURL ?? URL(fileURLWithPath: "/")).appendingPathComponent("www")
        root = www.standardizedFileURL
    }

    /// Starts listening and calls back with the bound port, or nil when the server cannot start.
    func start(completion: @escaping (UInt16?) -> Void) {
        queue.async { [weak self] in
            guard let self else {
                completion(nil)
                return
            }
            self.startOnQueue(port: Self.preferredPort) { first in
                if let first {
                    completion(first)
                    return
                }
                // The fixed port is busy (another app, or a second copy of this app).
                // Use any free port. The wallet still works, but it starts with empty storage.
                self.startOnQueue(port: 0) { second in
                    completion(second)
                }
            }
        }
    }

    // MARK: - Listener

    private func startOnQueue(port: UInt16, completion: @escaping (UInt16?) -> Void) {
        let parameters = NWParameters.tcp
        parameters.allowLocalEndpointReuse = true
        let nwPort = port == 0 ? NWEndpoint.Port.any : (NWEndpoint.Port(rawValue: port) ?? .any)
        // Loopback only: other devices cannot reach this server, on the fixed port and the fallback.
        parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: NWEndpoint.Host("127.0.0.1"), port: nwPort)
        guard let listener = try? NWListener(using: parameters) else {
            completion(nil)
            return
        }
        var settled = false
        listener.stateUpdateHandler = { [weak self, weak listener] state in
            guard let self, !settled else { return }
            switch state {
            case .ready:
                settled = true
                let bound = listener?.port?.rawValue ?? 0
                completion(bound > 0 ? bound : nil)
            case .failed, .waiting:
                settled = true
                listener?.cancel()
                if self.listener === listener { self.listener = nil }
                completion(nil)
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.handle(connection)
        }
        self.listener = listener
        listener.start(queue: queue)
    }

    // MARK: - Requests

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        receiveRequest(connection, buffer: Data())
    }

    private func receiveRequest(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            var request = buffer
            if let data, !data.isEmpty {
                request.append(data)
            }
            if error != nil || request.count > 64 * 1024 {
                connection.cancel()
                return
            }
            if request.range(of: Data("\r\n\r\n".utf8)) != nil {
                self.respond(connection, request: request)
                return
            }
            if isComplete {
                connection.cancel()
                return
            }
            self.receiveRequest(connection, buffer: request)
        }
    }

    private func respond(_ connection: NWConnection, request: Data) {
        guard let head = String(data: request, encoding: .utf8),
              let firstLine = head.components(separatedBy: "\r\n").first else {
            send(connection, status: "400 Bad Request", contentType: "text/plain; charset=utf-8", body: Data("Bad request".utf8))
            return
        }
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else {
            send(connection, status: "400 Bad Request", contentType: "text/plain; charset=utf-8", body: Data("Bad request".utf8))
            return
        }
        let method = String(parts[0]).uppercased()
        guard method == "GET" || method == "HEAD" else {
            send(connection, status: "405 Method Not Allowed", contentType: "text/plain; charset=utf-8", body: Data("Method not allowed".utf8))
            return
        }
        var path = String(parts[1])
        if let cut = path.firstIndex(of: "?") { path = String(path[..<cut]) }
        if let cut = path.firstIndex(of: "#") { path = String(path[..<cut]) }
        path = path.removingPercentEncoding ?? path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let relative = path.hasPrefix("/") ? String(path.dropFirst()) : path
        guard !relative.isEmpty, !relative.hasSuffix("/"), !relative.contains(".."), !relative.contains("\0") else {
            send(connection, status: "404 Not Found", contentType: "text/plain; charset=utf-8", body: Data("Not found".utf8))
            return
        }
        let target = root.appendingPathComponent(relative).standardizedFileURL
        let rootPath = root.path.hasSuffix("/") ? root.path : root.path + "/"
        guard target.path.hasPrefix(rootPath), let body = try? Data(contentsOf: target) else {
            send(connection, status: "404 Not Found", contentType: "text/plain; charset=utf-8", body: Data("Not found".utf8))
            return
        }
        let isHead = method == "HEAD"
        send(
            connection,
            status: "200 OK",
            contentType: Self.mimeType(for: target.pathExtension),
            body: isHead ? Data() : body,
            length: body.count
        )
    }

    private func send(_ connection: NWConnection, status: String, contentType: String, body: Data, length: Int? = nil) {
        let size = length ?? body.count
        var header = "HTTP/1.1 \(status)\r\n"
        header += "Content-Type: \(contentType)\r\n"
        header += "Content-Length: \(size)\r\n"
        header += "Cache-Control: no-store\r\n"
        header += "X-Content-Type-Options: nosniff\r\n"
        header += "Connection: close\r\n\r\n"
        var response = Data(header.utf8)
        response.append(body)
        connection.send(content: response, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    private static func mimeType(for ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "webmanifest": return "application/manifest+json; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "txt": return "text/plain; charset=utf-8"
        default: return "application/octet-stream"
        }
    }
}
