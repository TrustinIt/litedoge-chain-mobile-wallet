import Foundation
import Network
import WebKit

/// Bridge for window.LiteDogeNative: raw TCP sockets to LiteDoge peers, so the built-in
/// light node works inside WKWebView. It is the iOS counterpart of the Android TcpBridge.
final class TcpBridge: NSObject, WKScriptMessageHandler {
    private final class Connection {
        let id: String
        let socket: NWConnection
        let host: String
        let port: UInt16
        var ready = false
        var cancelled = false
        var finished = false

        init(id: String, socket: NWConnection, host: String, port: UInt16) {
            self.id = id
            self.socket = socket
            self.host = host
            self.port = port
        }
    }

    private weak var webView: WKWebView?
    private let queue = DispatchQueue(label: "org.litedoge.pocket.tcp", qos: .userInitiated)
    private var connections: [String: Connection] = [:]

    func attach(webView: WKWebView) {
        self.webView = webView
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let method = body["method"] as? String else { return }
        let args = body["args"] as? [Any] ?? []
        switch method {
        case "tcpConnect":
            let id = args.first as? String ?? ""
            let host = args.count > 1 ? (args[1] as? String ?? "") : ""
            let port = args.count > 2 ? (args[2] as? Int ?? 0) : 0
            connect(id: id, host: host, port: port)
        case "tcpWrite":
            let id = args.first as? String ?? ""
            let base64 = args.count > 1 ? (args[1] as? String ?? "") : ""
            write(id: id, base64: base64)
        case "tcpClose":
            close(id: args.first as? String ?? "")
        default:
            break
        }
    }

    // MARK: - Connect, read, write, close

    private func connect(id: String, host: String, port: Int) {
        guard !id.isEmpty else { return }
        let trimmed = host.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, port > 0, port <= 65535, let nwPort = NWEndpoint.Port(rawValue: UInt16(port)) else {
            emit(id: id, event: "error", data: "Peer address is not valid.")
            return
        }
        queue.async { [weak self] in
            guard let self else { return }
            if let old = self.connections[id] {
                old.cancelled = true
                old.finished = true
                old.socket.cancel()
                self.connections[id] = nil
            }
            let options = NWProtocolTCP.Options()
            options.noDelay = true
            options.enableKeepalive = true
            options.keepaliveIdle = 30
            options.connectionTimeout = 12
            let parameters = NWParameters(tls: nil, tcp: options)
            let socket = NWConnection(to: NWEndpoint.hostPort(host: NWEndpoint.Host(trimmed), port: nwPort), using: parameters)
            let connection = Connection(id: id, socket: socket, host: trimmed, port: UInt16(port))
            self.connections[id] = connection
            socket.stateUpdateHandler = { [weak self] state in
                self?.handleState(connection, state: state)
            }
            socket.start(queue: self.queue)
        }
    }

    private func handleState(_ connection: Connection, state: NWConnection.State) {
        switch state {
        case .ready:
            guard !connection.cancelled else { return }
            connection.ready = true
            emit(id: connection.id, event: "connected", data: "")
            receive(connection)
        case .waiting(let error), .failed(let error):
            guard !connection.cancelled else { return }
            fail(connection, message: Self.describe(error, host: connection.host, port: connection.port))
        default:
            break
        }
    }

    private func receive(_ connection: Connection) {
        connection.socket.receive(minimumIncompleteLength: 1, maximumLength: 32 * 1024) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty, !connection.cancelled {
                self.emit(id: connection.id, event: "data", data: data.base64EncodedString())
            }
            if isComplete || error != nil {
                self.finishFromRemote(connection)
                return
            }
            if !connection.cancelled {
                self.receive(connection)
            }
        }
    }

    private func write(id: String, base64: String) {
        queue.async { [weak self] in
            guard let self, let connection = self.connections[id], connection.ready, !connection.cancelled else { return }
            guard let data = Data(base64Encoded: base64), !data.isEmpty else { return }
            connection.socket.send(content: data, completion: .contentProcessed { [weak self] error in
                guard let self, let error else { return }
                guard !connection.cancelled else { return }
                self.fail(connection, message: "Could not send to peer \(connection.host):\(connection.port): \(error.localizedDescription)")
            })
        }
    }

    private func close(id: String) {
        queue.async { [weak self] in
            guard let self else { return }
            guard let connection = self.connections[id] else { return }
            connection.cancelled = true
            connection.finished = true
            connection.socket.cancel()
            self.connections[id] = nil
        }
    }

    /// The peer closed the socket or the network dropped.
    private func finishFromRemote(_ connection: Connection) {
        guard !connection.finished else { return }
        connection.finished = true
        connection.cancelled = true
        connection.socket.cancel()
        if connections[connection.id] === connection {
            connections[connection.id] = nil
        }
        emit(id: connection.id, event: "closed", data: "")
    }

    /// The connection failed or a send failed: report the error, then mark the socket closed.
    private func fail(_ connection: Connection, message: String) {
        guard !connection.finished else { return }
        connection.finished = true
        connection.cancelled = true
        connection.socket.cancel()
        if connections[connection.id] === connection {
            connections[connection.id] = nil
        }
        emit(id: connection.id, event: "error", data: message)
        emit(id: connection.id, event: "closed", data: "")
    }

    private static func describe(_ error: Error, host: String, port: UInt16) -> String {
        let target = "\(host):\(port)"
        if let nwError = error as? NWError {
            switch nwError {
            case .posix(let code):
                switch code {
                case .ECONNREFUSED:
                    return "Peer \(target) refused the connection."
                case .ETIMEDOUT:
                    return "Peer \(target) did not answer."
                case .ENETUNREACH, .EHOSTUNREACH:
                    return "Peer \(target) is not reachable on this network."
                default:
                    break
                }
            case .dns:
                return "Could not find peer \(target)."
            default:
                break
            }
        }
        return "Could not connect to peer \(target)."
    }

    private func emit(id: String, event: String, data: String) {
        guard let argsData = try? JSONSerialization.data(withJSONObject: [id, event, data], options: []),
              let argsJSON = String(data: argsData, encoding: .utf8) else { return }
        let script = "window.__litedogeTcpMark && window.__litedogeTcpMark(\(argsJSON)[0], \(argsJSON)[1]); "
            + "window.__litedogeTcp && window.__litedogeTcp.onEvent(\(argsJSON)[0], \(argsJSON)[1], \(argsJSON)[2]);"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(script, completionHandler: nil)
        }
    }
}
