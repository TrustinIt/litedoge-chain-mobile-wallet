package org.litedoge.pocket;

import android.util.Base64;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.util.Collections;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Raw TCP bridge for the built-in light node.
 *
 * The wallet JavaScript calls tcpConnect/tcpWrite/tcpClose and receives
 * window.__litedogeTcp.onEvent(id, event, data) callbacks. Only the app's own
 * bundled scripts can call this object; no remote page is loaded in the WebView.
 */
public final class TcpBridge {
    private static final int CONNECT_TIMEOUT_MS = 12000;
    private static final int READ_BUFFER_BYTES = 32768;

    private final WebView webView;
    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Map<String, Socket> sockets = new ConcurrentHashMap<>();
    private final Set<String> cancelled = Collections.newSetFromMap(new ConcurrentHashMap<String, Boolean>());

    TcpBridge(WebView webView) {
        this.webView = webView;
    }

    @JavascriptInterface
    public void tcpConnect(final String id, final String host, final int port) {
        if (id == null || host == null || host.isEmpty() || port <= 0 || port > 65535) {
            emit(id, "error", "Invalid peer address");
            return;
        }
        cancelled.remove(id);
        executor.execute(new Runnable() {
            @Override
            public void run() {
                Socket socket = new Socket();
                try {
                    InetSocketAddress address = new InetSocketAddress(host, port);
                    if (address.isUnresolved()) {
                        throw new IOException("Cannot resolve peer host " + host);
                    }
                    socket.connect(address, CONNECT_TIMEOUT_MS);
                    if (cancelled.contains(id)) {
                        closeQuietly(socket);
                        return;
                    }
                    socket.setTcpNoDelay(true);
                    socket.setKeepAlive(true);
                    Socket previous = sockets.put(id, socket);
                    if (previous != null) closeQuietly(previous);
                    emit(id, "connected", "");
                    readLoop(id, socket);
                } catch (Exception error) {
                    // close() on the JS side deletes its event sink, so a late error is ignored there.
                    boolean wasCurrent = sockets.remove(id) != null;
                    if (wasCurrent || !cancelled.contains(id)) {
                        emit(id, "error", message(error));
                    }
                } finally {
                    closeQuietly(socket);
                }
            }
        });
    }

    private void readLoop(String id, Socket socket) throws IOException {
        InputStream input = socket.getInputStream();
        byte[] buffer = new byte[READ_BUFFER_BYTES];
        while (true) {
            int count = input.read(buffer);
            if (count < 0) break;
            if (count > 0) {
                emit(id, "data", Base64.encodeToString(buffer, 0, count, Base64.NO_WRAP));
            }
        }
        boolean wasCurrent = sockets.remove(id, socket);
        if (wasCurrent) emit(id, "closed", "");
    }

    @JavascriptInterface
    public boolean tcpWrite(String id, String base64) {
        if (id == null || base64 == null || cancelled.contains(id)) return false;
        Socket socket = sockets.get(id);
        if (socket == null || socket.isClosed() || !socket.isConnected()) return false;
        try {
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            OutputStream output = socket.getOutputStream();
            output.write(data);
            output.flush();
            return true;
        } catch (Exception error) {
            // Return false so the JavaScript caller sees the failure and closes the transport.
            Socket broken = sockets.remove(id);
            if (broken != null) closeQuietly(broken);
            return false;
        }
    }

    @JavascriptInterface
    public void tcpClose(String id) {
        if (id == null) return;
        cancelled.add(id);
        Socket socket = sockets.remove(id);
        if (socket != null) closeQuietly(socket);
    }

    /** Close every socket and stop worker threads. Called when the activity is destroyed. */
    void shutdown() {
        for (String id : new HashSet<>(sockets.keySet())) {
            cancelled.add(id);
            closeQuietly(sockets.remove(id));
        }
        executor.shutdownNow();
    }

    private void emit(final String id, final String event, final String data) {
        if (id == null) return;
        try {
            final String script =
                "window.__litedogeTcp && window.__litedogeTcp.onEvent("
                    + JSONObject.quote(id) + ","
                    + JSONObject.quote(event) + ","
                    + JSONObject.quote(data == null ? "" : data) + ");";
            webView.post(new Runnable() {
                @Override
                public void run() {
                    try {
                        webView.evaluateJavascript(script, null);
                    } catch (Exception ignored) {
                        // WebView is gone.
                    }
                }
            });
        } catch (Exception ignored) {
            // WebView is gone.
        }
    }

    private static String message(Exception error) {
        String text = error.getMessage();
        if (error instanceof java.net.SocketTimeoutException) return "Peer connection timed out.";
        if (text == null || text.isEmpty()) return "Peer connection failed.";
        return text;
    }

    private static void closeQuietly(Socket socket) {
        if (socket == null) return;
        try {
            socket.close();
        } catch (Exception ignored) {
            // Already closed.
        }
    }
}
