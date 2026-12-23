package org.litedoge.pocket;

import android.Manifest;
import android.app.Activity;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.Uri;
import android.os.Build;
import android.os.CancellationSignal;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;
import java.util.Locale;
import java.util.concurrent.Executor;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.SSLException;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Device features for the bundled wallet UI, exposed as window.LiteDogeApp.
 *
 * It handles fingerprint unlock (Android Keystore key that needs biometric auth),
 * background sync service control, payment notifications, sharing a backup file,
 * opening links in the browser and the secure-screen flag. No remote page is
 * loaded in the WebView, so only the app's own scripts can call these methods.
 *
 * Callback to JavaScript: window.__litedogeApp.onEvent(type, dataJson).
 * Biometric results use type 'biometric-enabled', 'biometric-unlock' or
 * 'biometric-disabled' and a JSON string such as {"ok":true,"value":"..."}.
 */
public final class NativeBridge {
    private static final String CHANNEL_ALERTS = "litedoge_alerts";
    private static final String PREFS_NAME = "litedoge_secure";
    private static final String PREF_IV = "bio_iv";
    private static final String PREF_CT = "bio_ct";
    private static final String KEY_ALIAS = "litedoge_bio_key";
    private static final int REQUEST_CODE_NOTIFICATIONS = 4103;
    private static final int NOTIFY_ID_BASE = 3000;
    private static final int HTTP_CONNECT_TIMEOUT_MS = 8000;
    private static final int HTTP_READ_TIMEOUT_MS = 15000;
    private static final int HTTP_MAX_BYTES = 4 * 1024 * 1024;
    private static final String HTTP_OFFLINE_MESSAGE = "Cannot reach the explorer. Check the address and your connection.";
    private static final String HTTP_CERT_MESSAGE = "The explorer HTTPS connection failed. Check the address and its certificate.";

    private final Activity activity;
    private final WebView webView;
    private final AtomicInteger notifyCounter = new AtomicInteger(0);
    private final ExecutorService httpExecutor = Executors.newCachedThreadPool();
    /** Runs on the UI thread; used for BiometricPrompt callbacks. */
    final Executor mainExecutor = new Executor() {
        @Override
        public void execute(Runnable command) {
            activity.runOnUiThread(command);
        }
    };

    NativeBridge(Activity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    SharedPreferences prefs() {
        return activity.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    // ------------------------------------------------------------ capabilities

    @JavascriptInterface
    public String getCapabilities() {
        try {
            JSONObject caps = new JSONObject();
            caps.put("biometric", biometricAvailable());
            caps.put("sdk", Build.VERSION.SDK_INT);
            caps.put("background", true);
            return caps.toString();
        } catch (Exception error) {
            return "{\"biometric\":false,\"sdk\":" + Build.VERSION.SDK_INT + ",\"background\":true}";
        }
    }

    @JavascriptInterface
    public boolean biometricAvailable() {
        if (Build.VERSION.SDK_INT < 29) return false;
        KeyguardManager keyguard = (KeyguardManager) activity.getSystemService(Context.KEYGUARD_SERVICE);
        if (keyguard == null || !keyguard.isDeviceSecure()) return false;
        PackageManager pm = activity.getPackageManager();
        if (pm == null) return false;
        boolean hasSensor = pm.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)
            || pm.hasSystemFeature("android.hardware.biometrics.face")
            || pm.hasSystemFeature("android.hardware.biometrics.iris");
        if (!hasSensor) return false;
        try {
            // Keystore crypto needs an enrolled strong biometric (fingerprint, iris or face).
            BiometricManager manager = activity.getSystemService(BiometricManager.class);
            if (manager == null) return false;
            int result = Build.VERSION.SDK_INT >= 30
                ? manager.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG)
                : manager.canAuthenticate();
            return result == BiometricManager.BIOMETRIC_SUCCESS;
        } catch (Throwable error) {
            return true;
        }
    }

    @JavascriptInterface
    public boolean biometricIsEnabled() {
        try {
            SharedPreferences prefs = prefs();
            if (!prefs.contains(PREF_IV) || !prefs.contains(PREF_CT)) return false;
            if (Build.VERSION.SDK_INT < 29) return false;
            return getExistingKey() != null;
        } catch (Throwable error) {
            return false;
        }
    }

    @JavascriptInterface
    public void biometricEnable(final String password) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (!biometricAvailable()) {
                    emit("biometric-enabled", errorJson("Fingerprint unlock is not available on this device."));
                    return;
                }
                if (Build.VERSION.SDK_INT < 29) {
                    emit("biometric-enabled", errorJson("Fingerprint unlock needs Android 10 or newer."));
                    return;
                }
                if (password == null || password.isEmpty()) {
                    emit("biometric-enabled", errorJson("Enter your wallet password first."));
                    return;
                }
                try {
                    Bio.enable(NativeBridge.this, password);
                } catch (Throwable error) {
                    emit("biometric-enabled", errorJson(messageOf(error, "Fingerprint unlock could not be set up.")));
                }
            }
        });
    }

    @JavascriptInterface
    public void biometricUnlock() {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (Build.VERSION.SDK_INT < 29) {
                    emit("biometric-unlock", errorJson("Fingerprint unlock needs Android 10 or newer."));
                    return;
                }
                try {
                    Bio.unlock(NativeBridge.this);
                } catch (Throwable error) {
                    emit("biometric-unlock", errorJson(messageOf(error, "Fingerprint unlock failed.")));
                }
            }
        });
    }

    @JavascriptInterface
    public void biometricDisable() {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                deleteKey();
                prefs().edit().remove(PREF_IV).remove(PREF_CT).apply();
                emit("biometric-disabled", "{\"ok\":true}");
            }
        });
    }

    // ------------------------------------------------------------ background sync

    @JavascriptInterface
    public void startBackgroundSync() {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Intent intent = new Intent(activity, BackgroundSyncService.class);
                    intent.setAction(BackgroundSyncService.ACTION_START);
                    if (Build.VERSION.SDK_INT >= 26) {
                        activity.startForegroundService(intent);
                    } else {
                        activity.startService(intent);
                    }
                } catch (Exception ignored) {
                    // The app keeps working in the foreground.
                }
            }
        });
    }

    @JavascriptInterface
    public void stopBackgroundSync() {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    activity.stopService(new Intent(activity, BackgroundSyncService.class));
                } catch (Exception ignored) {
                    // Already stopped.
                }
            }
        });
    }

    // -------------------------------------------------------------- notifications

    @JavascriptInterface
    public void requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return;
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                        activity.requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_CODE_NOTIFICATIONS);
                    }
                } catch (Exception ignored) {
                    // Permission can also be granted in system settings.
                }
            }
        });
    }

    @JavascriptInterface
    public void notify(final String title, final String body) {
        try {
            if (Build.VERSION.SDK_INT >= 33
                && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                return;
            }
            final NotificationManager manager = (NotificationManager) activity.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;
            if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL_ALERTS) == null) {
                NotificationChannel channel = new NotificationChannel(CHANNEL_ALERTS, "Payment alerts", NotificationManager.IMPORTANCE_DEFAULT);
                channel.setDescription("Alerts when LDOGE arrives in your wallet.");
                manager.createNotificationChannel(channel);
            }
            activity.runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        Intent open = new Intent(activity, MainActivity.class);
                        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                        PendingIntent contentIntent = PendingIntent.getActivity(
                            activity,
                            2002,
                            open,
                            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                        );
                        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                            ? new Notification.Builder(activity, CHANNEL_ALERTS)
                            : new Notification.Builder(activity);
                        String safeTitle = title == null || title.isEmpty() ? "LiteDoge-Chain Mobile Wallet" : title;
                        String safeBody = body == null ? "" : body;
                        builder.setSmallIcon(android.R.drawable.ic_dialog_info)
                            .setContentTitle(safeTitle)
                            .setContentText(safeBody)
                            .setStyle(new Notification.BigTextStyle().bigText(safeBody))
                            .setContentIntent(contentIntent)
                            .setAutoCancel(true);
                        int id = NOTIFY_ID_BASE + Math.floorMod(notifyCounter.incrementAndGet(), 500);
                        manager.notify(id, builder.build());
                    } catch (Exception ignored) {
                        // A missing notification is not fatal.
                    }
                }
            });
        } catch (Exception ignored) {
            // A missing notification is not fatal.
        }
    }

    // ------------------------------------------------------------ share / links / screen

    @JavascriptInterface
    public void shareText(final String filename, final String text) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Intent send = new Intent(Intent.ACTION_SEND);
                    send.setType("text/plain");
                    send.putExtra(Intent.EXTRA_SUBJECT, filename == null || filename.isEmpty() ? "LiteDoge-Chain Mobile Wallet backup" : filename);
                    send.putExtra(Intent.EXTRA_TEXT, text == null ? "" : text);
                    Intent chooser = Intent.createChooser(send, "Save or share wallet backup");
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(chooser);
                } catch (Exception ignored) {
                    // No app can take the text. The web fallback handles it on the web build.
                }
            }
        });
    }

    @JavascriptInterface
    public void openUrl(final String url) {
        if (url == null) return;
        final String trimmed = url.trim();
        String lower = trimmed.toLowerCase(Locale.US);
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) return;
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(trimmed));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(intent);
                } catch (Exception ignored) {
                    // No browser on this device.
                }
            }
        });
    }

    @JavascriptInterface
    public void setSecureScreen(final boolean enabled) {
        activity.runOnUiThread(new Runnable() {
            @Override
            public void run() {
                try {
                    Window window = activity.getWindow();
                    if (window == null) return;
                    if (enabled) {
                        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE);
                    } else {
                        window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE);
                    }
                } catch (Exception ignored) {
                    // The flag is a best-effort protection.
                }
            }
        });
    }

    // ------------------------------------------------------------ explorer reads

    /**
     * Read-only GET for the read-only Explorer tab. The app's own HTTP client does not apply
     * the browser CORS rule, so an explorer that sends no CORS headers still works in the app.
     * The answer goes back as window.__litedogeApp.onEvent(eventType, json).
     */
    @JavascriptInterface
    public void httpGet(final String eventType, final String rawUrl) {
        if (eventType == null || eventType.isEmpty()) return;
        final String text = rawUrl == null ? "" : rawUrl.trim();
        final String lower = text.toLowerCase(Locale.US);
        if (!lower.startsWith("http://") && !lower.startsWith("https://")) {
            emit(eventType, httpErrorJson("The explorer address must start with http:// or https://.", false));
            return;
        }
        httpExecutor.execute(new Runnable() {
            @Override
            public void run() {
                HttpURLConnection connection = null;
                try {
                    URL url = new URL(text);
                    connection = (HttpURLConnection) url.openConnection();
                    connection.setRequestMethod("GET");
                    connection.setConnectTimeout(HTTP_CONNECT_TIMEOUT_MS);
                    connection.setReadTimeout(HTTP_READ_TIMEOUT_MS);
                    connection.setInstanceFollowRedirects(true);
                    connection.setUseCaches(false);
                    connection.setRequestProperty("Accept", "application/json, text/plain, */*");
                    int status = connection.getResponseCode();
                    InputStream stream = status >= 200 && status < 300 ? connection.getInputStream() : connection.getErrorStream();
                    String body = readResponseText(stream);
                    JSONObject out = new JSONObject();
                    out.put("ok", true);
                    out.put("status", status);
                    out.put("body", body);
                    emit(eventType, out.toString());
                } catch (SocketTimeoutException error) {
                    emit(eventType, httpErrorJson("The explorer did not answer in time.", true));
                } catch (SSLException error) {
                    emit(eventType, httpErrorJson(HTTP_CERT_MESSAGE, false));
                } catch (Exception error) {
                    emit(eventType, httpErrorJson(HTTP_OFFLINE_MESSAGE, false));
                } finally {
                    if (connection != null) connection.disconnect();
                }
            }
        });
    }

    private static String readResponseText(InputStream stream) throws IOException {
        if (stream == null) return "";
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[16384];
            int total = 0;
            for (;;) {
                int count = stream.read(buffer);
                if (count < 0) break;
                total += count;
                if (total > HTTP_MAX_BYTES) throw new IOException("The explorer answer is too large.");
                out.write(buffer, 0, count);
            }
            return out.toString("UTF-8");
        } finally {
            try {
                stream.close();
            } catch (Exception ignored) {
                // Nothing to close.
            }
        }
    }

    private static String httpErrorJson(String message, boolean timedOut) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("error", message);
            if (timedOut) out.put("timedOut", true);
            return out.toString();
        } catch (Exception error) {
            return "{\"ok\":false,\"error\":\"" + HTTP_OFFLINE_MESSAGE + "\"}";
        }
    }

    /** Stop explorer read workers. Called when the activity is destroyed. */
    void shutdown() {
        httpExecutor.shutdownNow();
    }

    // -------------------------------------------------------------------- events

    void emit(final String type, final String data) {
        if (webView == null) return;
        try {
            final String script = "window.__litedogeApp && window.__litedogeApp.onEvent("
                + JSONObject.quote(type) + ","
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

    static String errorJson(String message) {
        try {
            JSONObject out = new JSONObject();
            out.put("ok", false);
            out.put("error", message == null || message.isEmpty() ? "Fingerprint unlock failed." : message);
            return out.toString();
        } catch (Exception error) {
            return "{\"ok\":false,\"error\":\"Fingerprint unlock failed.\"}";
        }
    }

    private static String messageOf(Throwable error, String fallback) {
        String text = error == null ? null : error.getMessage();
        return text == null || text.isEmpty() ? fallback : text;
    }

    // Keystore keys are available since Android 6, so these helpers are safe on every supported version.

    static SecretKey getExistingKey() throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        if (!keyStore.containsAlias(KEY_ALIAS)) return null;
        Key key = keyStore.getKey(KEY_ALIAS, null);
        return key instanceof SecretKey ? (SecretKey) key : null;
    }

    static SecretKey getOrCreateKey() throws Exception {
        SecretKey existing = getExistingKey();
        if (existing != null) return existing;
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec.Builder builder = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(true);
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
        } else {
            builder.setUserAuthenticationValidityDurationSeconds(-1);
        }
        generator.init(builder.build());
        return generator.generateKey();
    }

    static void deleteKey() {
        try {
            KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
            keyStore.load(null);
            if (keyStore.containsAlias(KEY_ALIAS)) keyStore.deleteEntry(KEY_ALIAS);
        } catch (Exception ignored) {
            // Nothing to delete.
        }
    }

    /**
     * BiometricPrompt code stays in this nested class so older Android versions
     * never load the API 28+ BiometricPrompt class.
     */
    private static final class Bio {
        private static boolean promptOpen = false;

        static void handleCryptoError(final NativeBridge host, Throwable error, String event) {
            boolean invalidated = error instanceof KeyPermanentlyInvalidatedException;
            if (!invalidated && error != null && error.getCause() instanceof KeyPermanentlyInvalidatedException) {
                invalidated = true;
            }
            String message = error == null || error.getMessage() == null ? "" : error.getMessage();
            if (!invalidated && message.toLowerCase(Locale.US).contains("invalidated")) invalidated = true;
            if (invalidated) {
                NativeBridge.deleteKey();
                host.prefs().edit().remove(PREF_IV).remove(PREF_CT).apply();
                host.emit(event, errorJson("Fingerprint unlock was reset. Set it up again with your wallet password."));
                return;
            }
            host.emit(event, errorJson(message.isEmpty() ? "Fingerprint unlock failed. Use your wallet password." : message));
        }

        static void enable(final NativeBridge host, final String password) {
            if (promptOpen) {
                host.emit("biometric-enabled", errorJson("A fingerprint prompt is already open. Finish it or try again."));
                return;
            }
            final SharedPreferences prefs = host.prefs();
            try {
                SecretKey key = NativeBridge.getOrCreateKey();
                final Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, key);

                BiometricPrompt.Builder builder = new BiometricPrompt.Builder(host.activity)
                    .setTitle("Enable fingerprint unlock")
                    .setNegativeButton("Cancel", host.mainExecutor, new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            promptOpen = false;
                            host.emit("biometric-enabled", errorJson("Fingerprint unlock was cancelled."));
                        }
                    });
                if (Build.VERSION.SDK_INT >= 30) {
                    builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG);
                }
                final BiometricPrompt prompt = builder.build();

                promptOpen = true;
                prompt.authenticate(
                    new BiometricPrompt.CryptoObject(cipher),
                    new CancellationSignal(),
                    host.mainExecutor,
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            promptOpen = false;
                            try {
                                BiometricPrompt.CryptoObject crypto = result == null ? null : result.getCryptoObject();
                                Cipher used = crypto != null && crypto.getCipher() != null ? crypto.getCipher() : cipher;
                                byte[] encrypted = used.doFinal(password.getBytes(StandardCharsets.UTF_8));
                                byte[] iv = used.getIV();
                                if (iv == null) throw new IllegalStateException("Missing encryption IV.");
                                prefs.edit()
                                    .putString(PREF_IV, Base64.encodeToString(iv, Base64.NO_WRAP))
                                    .putString(PREF_CT, Base64.encodeToString(encrypted, Base64.NO_WRAP))
                                    .apply();
                                host.emit("biometric-enabled", "{\"ok\":true}");
                            } catch (Exception error) {
                                handleCryptoError(host, error, "biometric-enabled");
                            }
                        }

                        @Override
                        public void onAuthenticationError(int errorCode, CharSequence errString) {
                            promptOpen = false;
                            String text = errString == null ? "" : errString.toString();
                            host.emit("biometric-enabled", errorJson(text.isEmpty() ? "Fingerprint unlock was cancelled." : text));
                        }

                        @Override
                        public void onAuthenticationFailed() {
                            // The system prompt stays open and shows "Not recognized".
                        }
                    }
                );
            } catch (Exception error) {
                promptOpen = false;
                handleCryptoError(host, error, "biometric-enabled");
            }
        }

        static void unlock(final NativeBridge host) {
            if (promptOpen) {
                host.emit("biometric-unlock", errorJson("A fingerprint prompt is already open. Finish it or try again."));
                return;
            }
            final SharedPreferences prefs = host.prefs();
            final String ivText = prefs.getString(PREF_IV, null);
            final String ctText = prefs.getString(PREF_CT, null);
            if (ivText == null || ctText == null) {
                host.emit("biometric-unlock", errorJson("Fingerprint unlock is not set up."));
                return;
            }
            try {
                SecretKey key = NativeBridge.getExistingKey();
                if (key == null) {
                    prefs.edit().remove(PREF_IV).remove(PREF_CT).apply();
                    host.emit("biometric-unlock", errorJson("Fingerprint unlock is not set up. Use your wallet password."));
                    return;
                }
                final byte[] iv = Base64.decode(ivText, Base64.NO_WRAP);
                final byte[] encrypted = Base64.decode(ctText, Base64.NO_WRAP);
                final Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));

                BiometricPrompt.Builder builder = new BiometricPrompt.Builder(host.activity)
                    .setTitle("Unlock LiteDoge-Chain Mobile Wallet")
                    .setNegativeButton("Use password", host.mainExecutor, new DialogInterface.OnClickListener() {
                        @Override
                        public void onClick(DialogInterface dialog, int which) {
                            promptOpen = false;
                            host.emit("biometric-unlock", errorJson("Use your wallet password."));
                        }
                    });
                if (Build.VERSION.SDK_INT >= 30) {
                    builder.setAllowedAuthenticators(BiometricManager.Authenticators.BIOMETRIC_STRONG);
                }
                final BiometricPrompt prompt = builder.build();

                promptOpen = true;
                prompt.authenticate(
                    new BiometricPrompt.CryptoObject(cipher),
                    new CancellationSignal(),
                    host.mainExecutor,
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                            promptOpen = false;
                            try {
                                BiometricPrompt.CryptoObject crypto = result == null ? null : result.getCryptoObject();
                                Cipher used = crypto != null && crypto.getCipher() != null ? crypto.getCipher() : cipher;
                                String password = new String(used.doFinal(encrypted), StandardCharsets.UTF_8);
                                JSONObject out = new JSONObject();
                                out.put("ok", true);
                                out.put("value", password);
                                host.emit("biometric-unlock", out.toString());
                            } catch (Exception error) {
                                handleCryptoError(host, error, "biometric-unlock");
                            }
                        }

                        @Override
                        public void onAuthenticationError(int errorCode, CharSequence errString) {
                            promptOpen = false;
                            String text = errString == null ? "" : errString.toString();
                            host.emit("biometric-unlock", errorJson(text.isEmpty() ? "Use your wallet password." : text));
                        }

                        @Override
                        public void onAuthenticationFailed() {
                            // The system prompt stays open and shows "Not recognized".
                        }
                    }
                );
            } catch (Exception error) {
                promptOpen = false;
                handleCryptoError(host, error, "biometric-unlock");
            }
        }
    }
}
