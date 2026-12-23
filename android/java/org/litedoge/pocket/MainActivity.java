package org.litedoge.pocket;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

/**
 * LiteDoge-Chain Mobile Wallet Android shell.
 *
 * Serves the built wallet (copied to assets/www) from a private https origin
 * through shouldInterceptRequest, so ES modules, Web Crypto, IndexedDB and
 * fetch() all behave the same as on the web. The native TCP bridge lets the
 * in-app light node connect to LiteDoge peers directly. NativeBridge adds
 * fingerprint unlock, background sync, notifications, sharing and links.
 *
 * The screen is marked secure (FLAG_SECURE), so screenshots are blocked and
 * the app preview is hidden in the recent-apps view. The WebView is not paused
 * when the app goes to the background, so sync can keep running while
 * BackgroundSyncService is on. When the wallet locks, the app-level watch-only
 * sync uses the saved public address list and needs no keys.
 */
public class MainActivity extends Activity {
    private static final String APP_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + APP_HOST + "/index.html";
    private static final String BACKGROUND = "#17396a";
    private static final int CAMERA_REQUEST_CODE = 4101;
    private static final int FILE_CHOOSER_REQUEST_CODE = 4102;

    private WebView webView;
    private TcpBridge tcpBridge;
    private NativeBridge nativeBridge;
    private PermissionRequest pendingCameraRequest;
    private ValueCallback<Uri[]> pendingFileCallback;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Window window = getWindow();
        // Block screenshots and hide the app preview in the recent-apps list.
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        // Dark blue bars with light system icons, to match the dark wallet theme.
        window.setStatusBarColor(Color.parseColor(BACKGROUND));
        window.setNavigationBarColor(Color.parseColor(BACKGROUND));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor(BACKGROUND));

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setTextZoom(100);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        // The app comes from a private https:// origin and loads only its own bundled files.
        // Allow http:// chain service addresses, for example a service on the local network.
        // Navigation to other hosts is blocked below, so no remote page can load here.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);

        if ((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                if (request == null) return;
                MainActivity.this.runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        String[] resources = request.getResources();
                        boolean wantsVideo = false;
                        if (resources != null) {
                            for (String resource : resources) {
                                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                                    wantsVideo = true;
                                    break;
                                }
                            }
                        }
                        if (!wantsVideo) {
                            request.deny();
                            return;
                        }
                        if (MainActivity.this.checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            request.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                            return;
                        }
                        if (pendingCameraRequest != null) {
                            try {
                                pendingCameraRequest.deny();
                            } catch (Exception ignored) {
                                // Already answered.
                            }
                        }
                        pendingCameraRequest = request;
                        MainActivity.this.requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_REQUEST_CODE);
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> filePathCallback, FileChooserParams params) {
                if (filePathCallback == null) return false;
                if (pendingFileCallback != null) {
                    try {
                        pendingFileCallback.onReceiveValue(null);
                    } catch (Exception ignored) {
                        // Previous chooser is gone.
                    }
                    pendingFileCallback = null;
                }
                pendingFileCallback = filePathCallback;
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    intent.setType("*/*");
                    MainActivity.this.startActivityForResult(intent, FILE_CHOOSER_REQUEST_CODE);
                    return true;
                } catch (Exception error) {
                    pendingFileCallback = null;
                    try {
                        filePathCallback.onReceiveValue(null);
                    } catch (Exception ignored) {
                        // Callback is gone.
                    }
                    return false;
                }
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url != null && "https".equals(url.getScheme()) && APP_HOST.equals(url.getHost())) {
                    return serveLocal(url.getPath());
                }
                return null;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (url == null) return false;
                if ("https".equals(url.getScheme()) && APP_HOST.equals(url.getHost())) return false;
                // The wallet never navigates away to other pages.
                return true;
            }
        });

        tcpBridge = new TcpBridge(webView);
        webView.addJavascriptInterface(tcpBridge, "LiteDogeNative");
        nativeBridge = new NativeBridge(this, webView);
        webView.addJavascriptInterface(nativeBridge, "LiteDogeApp");
        setContentView(webView);
        webView.loadUrl(START_URL);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        if (requestCode == CAMERA_REQUEST_CODE) {
            PermissionRequest pending = pendingCameraRequest;
            pendingCameraRequest = null;
            if (pending != null) {
                try {
                    boolean granted = grantResults != null && grantResults.length > 0
                        && grantResults[0] == PackageManager.PERMISSION_GRANTED;
                    if (granted) {
                        pending.grant(new String[]{PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                    } else {
                        pending.deny();
                    }
                } catch (Exception ignored) {
                    // The request was already answered or the page is gone.
                }
            }
            return;
        }
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            ValueCallback<Uri[]> callback = pendingFileCallback;
            pendingFileCallback = null;
            if (callback != null) {
                Uri[] result = null;
                if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                    result = new Uri[]{data.getData()};
                }
                try {
                    callback.onReceiveValue(result);
                } catch (Exception ignored) {
                    // The page is gone.
                }
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private WebResourceResponse serveLocal(String path) {
        if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
        if (path.contains("..")) return textResponse(404, "Not Found", "Not found");

        // There is no chain service on this local origin. Tell the app clearly if it asks.
        if (path.startsWith("/api/")) {
            return jsonResponse(404, "{\"error\":\"No chain service is set. Open Settings and enter your chain service address.\"}");
        }

        try {
            InputStream stream = getAssets().open("www" + path);
            return assetResponse(path, 200, "OK", stream);
        } catch (IOException missing) {
            // Single-page app: unknown paths without a file extension fall back to index.html.
            if (!path.contains(".")) {
                try {
                    return assetResponse("/index.html", 200, "OK", getAssets().open("www/index.html"));
                } catch (IOException ignored) {
                    // Fall through to 404.
                }
            }
            return textResponse(404, "Not Found", "Not found");
        }
    }

    private WebResourceResponse assetResponse(String path, int status, String reason, InputStream stream) {
        String mime = mimeType(path);
        String encoding = isText(mime) ? "utf-8" : null;
        Map<String, String> headers = new HashMap<>();
        if (path.startsWith("/assets/")) {
            headers.put("Cache-Control", "public, max-age=31536000, immutable");
        } else {
            headers.put("Cache-Control", "no-cache");
        }
        return new WebResourceResponse(mime, encoding, status, reason, headers, stream);
    }

    private static WebResourceResponse jsonResponse(int status, String body) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Access-Control-Allow-Origin", "*");
        return new WebResourceResponse(
            "application/json", "utf-8", status, status == 200 ? "OK" : "Not Found", headers,
            new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    private static WebResourceResponse textResponse(int status, String reason, String body) {
        return new WebResourceResponse(
            "text/plain", "utf-8", status, reason, new HashMap<String, String>(),
            new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    private static boolean isText(String mime) {
        return mime.startsWith("text/")
            || mime.equals("application/json")
            || mime.equals("application/manifest+json")
            || mime.equals("image/svg+xml");
    }

    private static String mimeType(String path) {
        String lower = path.toLowerCase();
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".webmanifest")) return "application/manifest+json";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".ico")) return "image/x-icon";
        if (lower.endsWith(".txt")) return "text/plain";
        return "application/octet-stream";
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        if (pendingCameraRequest != null) {
            try {
                pendingCameraRequest.deny();
            } catch (Exception ignored) {
                // Already answered.
            }
            pendingCameraRequest = null;
        }
        if (pendingFileCallback != null) {
            try {
                pendingFileCallback.onReceiveValue(null);
            } catch (Exception ignored) {
                // Already answered.
            }
            pendingFileCallback = null;
        }
        if (tcpBridge != null) tcpBridge.shutdown();
        if (nativeBridge != null) nativeBridge.shutdown();
        if (webView != null) {
            webView.removeJavascriptInterface("LiteDogeNative");
            webView.removeJavascriptInterface("LiteDogeApp");
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
