package dev.onecli.ide;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts.*;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.webkit.*;
import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;
import java.io.IOException;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.util.Collections;
import java.util.HashMap;
import java.util.Locale;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.SSLException;
import org.json.JSONException;
import org.json.JSONObject;

public final class MainActivity extends ComponentActivity {
    private static final String ORIGIN = "https://" + WebViewAssetLoader.DEFAULT_DOMAIN;
    private static final String PAGE = ORIGIN + "/index.html";
    private static final String PREVIEW = ORIGIN + "/preview/";
    private static final String PROJECT_FILE = ORIGIN + "/project-file";
    private static final String CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            + "img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; "
            + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
    private final ExecutorService pool = Executors.newFixedThreadPool(4);
    private WebView web;
    private PairingStore store;
    private volatile Desktop desktop;
    private Reply scanReply;
    private Reply pairReply;
    private ValueCallback<Uri[]> upload;
    private final ConcurrentHashMap<Long, UploadBody> uploads = new ConcurrentHashMap<>();
    private record Download(Desktop source, String attachment, String fileQuery, Reply reply) {}
    private Download download;

    private final ActivityResultLauncher<ScanOptions> scanner = registerForActivityResult(
            new ScanContract(), result -> {
                if (scanReply == null) return;
                // Back cancels quietly. Only a permission denial needs guidance.
                var intent = result.getOriginalIntent();
                boolean denied = intent != null && intent.getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false);
                scanReply.send(result.getContents(), denied ? "cameraPermission" : null);
                scanReply = null;
            });

    private final ActivityResultLauncher<String[]> picker = registerForActivityResult(
            new OpenMultipleDocuments(), files -> {
                if (upload == null) return;
                upload.onReceiveValue(files.stream().filter(uri -> "content".equals(uri.getScheme()))
                        .toArray(Uri[]::new));
                upload = null;
            });

    // Give DocumentsUI the matching type even for names with spaces, + or #.
    private static final class SaveDocument extends CreateDocument {
        SaveDocument() { super("application/octet-stream"); }

        @Override public Intent createIntent(Context context, String name) {
            Intent intent = super.createIntent(context, name);
            int dot = name.lastIndexOf('.');
            if (dot > 0) {
                String extension = name.substring(dot + 1).toLowerCase(Locale.ROOT);
                String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension);
                if (type != null) intent.setType(type);
            }
            return intent;
        }
    }

    private final ActivityResultLauncher<String> saver = registerForActivityResult(
            new SaveDocument(), uri -> {
                Download pending = download;
                download = null;
                if (pending == null) return;
                Reply reply = pending.reply();
                if (uri == null) {
                    reply.send(false, null);
                    return;
                }
                pool.execute(() -> {
                    // The desktop may have revoked access while the picker was open.
                    // Get the authorized stream before opening the destination for writing.
                    try (var body = pending.fileQuery() != null
                                ? pending.source().openProjectFile(pending.fileQuery(), null).body()
                                : pending.source().openAttachment(pending.attachment(), true);
                         OutputStream out = getContentResolver().openOutputStream(uri)) {
                        if (out == null) throw new IOException();
                        copyStream(body.byteStream(), out);
                    } catch (Exception e) {
                        reply.send(null, "download");
                        return;
                    }
                    reply.send(true, null);
                });
            });

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        store = PairingStore.get(this);
        web = new WebView(this);
        FrameLayout container = new FrameLayout(this);
        container.addView(web);
        setContentView(container);
        ViewCompat.setOnApplyWindowInsetsListener(container, (view, insets) -> {
            var bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()
                    | WindowInsetsCompat.Type.displayCutout() | WindowInsetsCompat.Type.ime());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });
        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        WebViewAssetLoader assets = new WebViewAssetLoader.Builder()
                .addPathHandler("/", new WebViewAssetLoader.AssetsPathHandler(this)).build();
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (!request.isForMainFrame() && "GET".equals(request.getMethod())) {
                    if (url.startsWith(PREVIEW)) {
                        return preview(url.substring(PREVIEW.length()));
                    }
                    if (url.startsWith(PROJECT_FILE + "?")) {
                        String range = request.getRequestHeaders() != null
                                ? request.getRequestHeaders().get("Range") : null;
                        return projectFile(request.getUrl().getEncodedQuery(), range);
                    }
                }
                WebResourceResponse response = assets.shouldInterceptRequest(request.getUrl());
                if (response == null) return new WebResourceResponse("text/plain", "UTF-8", null);
                response.setResponseHeaders(Collections.singletonMap("Content-Security-Policy", CSP));
                return response;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> result,
                                                       FileChooserParams params) {
                if (upload != null) return false;
                upload = result;
                picker.launch(new String[]{"*/*"});
                return true;
            }
        });
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "OnePhone", Collections.singleton(ORIGIN),
                (view, message, origin, mainFrame, proxy) -> {
                    if (!mainFrame || !PAGE.equals(view.getUrl())) return;
                    try {
                        JSONObject input = new JSONObject(message.getData());
                        dispatch(input, new Reply(input.getLong("id"), proxy));
                    } catch (JSONException ignored) {
                        // Only the bundled main document implements this protocol.
                    }
                });
        } else {
            TextView notice = new TextView(this);
            notice.setText("请更新 Android System WebView\nUpdate Android System WebView");
            setContentView(notice);
            return;
        }
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                // After submission the native request owns the result. There is
                // no form to dismiss, and Back must not cancel or repeat it.
                if (pairReply != null) {
                    moveTaskToBack(true);
                    return;
                }
                web.evaluateJavascript("window.dispatchEvent(new Event('phoneback',{cancelable:true}))",
                        unhandled -> { if ("true".equals(unhandled)) moveTaskToBack(true); });
            }
        });
        web.loadUrl(PAGE);
    }

    private static void copyStream(java.io.InputStream input, OutputStream out) throws IOException {
        byte[] buffer = new byte[32768];
        for (int count; (count = input.read(buffer)) != -1;) out.write(buffer, 0, count);
    }

    // Runs off the UI thread. WebView closes the OkHttp stream when it finishes reading.
    private WebResourceResponse projectFile(String query, String range) {
        Desktop source = desktop;
        var headers = new HashMap<String, String>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
        if (source != null) {
            try {
                var response = source.openProjectFile(query, range);
                var body = response.body();
                String rawType = response.header("Content-Type", "application/octet-stream");
                String mime = rawType.split(";", 2)[0].trim();
                String encoding = rawType.toLowerCase(java.util.Locale.ROOT).contains("charset=utf-8") ? "UTF-8" : null;
                String acceptRanges = response.header("Accept-Ranges");
                if (acceptRanges != null) headers.put("Accept-Ranges", acceptRanges);
                String contentRange = response.header("Content-Range");
                if (contentRange != null) headers.put("Content-Range", contentRange);
                String contentLength = response.header("Content-Length");
                if (contentLength != null) headers.put("Content-Length", contentLength);
                int code = response.code();
                String reason = code == 206 ? "Partial Content" : "OK";
                return new WebResourceResponse(mime, encoding, code, reason, headers, body.byteStream());
            } catch (IOException | IllegalArgumentException ignored) {
                // Never forward an error document from the desktop into the local origin.
            }
        }
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", headers, null);
    }

    // Runs off the UI thread. WebView closes the OkHttp stream when it finishes reading.
    private WebResourceResponse preview(String id) {
        Desktop source = desktop;
        var headers = new HashMap<String, String>();
        headers.put("Cache-Control", "no-store");
        headers.put("X-Content-Type-Options", "nosniff");
        headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
        if (source != null) {
            try {
                var body = source.openAttachment(id, false);
                return new WebResourceResponse(body.contentType().toString(), null, 200, "OK",
                        headers, body.byteStream());
            } catch (IOException | IllegalArgumentException ignored) {
                // Never forward an error document from the desktop into the local origin.
            }
        }
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", headers, null);
    }

    // Expose only the fields the phone can compare with the desktop while offline.
    private JSONObject connect(JSONObject saved) throws Exception {
        if (saved == null) return null;
        desktop = saved.optBoolean("revoked") ? null : new Desktop(saved, this::onRevoked);
        return PairingStore.details(saved);
    }

    private void onRevoked(Desktop source) {
        try {
            store.revoke(source);
        } catch (Exception ignored) {
            // A storage failure must not leave the revoked workspace visible.
        }
        runOnUiThread(() -> {
            if (!isDestroyed() && source == desktop) {
                web.evaluateJavascript("window.dispatchEvent(new Event('revoked'))", null);
            }
        });
    }

    private void dispatch(JSONObject input, Reply reply) throws JSONException {
        String action = input.getString("action");
        if ("chunk".equals(action)) {
            UploadBody body = uploads.get(reply.id);
            if (body != null) body.accept(input.isNull("data") ? null : input.getString("data"));
            return;
        }
        if ("scan".equals(action)) {
            if (scanReply != null || !getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                reply.send(null, "camera");
                return;
            }
            scanReply = reply;
            scanner.launch(new ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .addExtra(Intents.Scan.SHOW_MISSING_CAMERA_PERMISSION_DIALOG, false)
                    .setOrientationLocked(false).setBeepEnabled(false).setPrompt(input.optString("prompt")));
            return;
        }
        Desktop source = desktop;
        if ("pair".equals(action)) {
            if (source != null || pairReply != null) {
                reply.send(null, "invalid");
                return;
            }
            pairReply = reply;
        }
        if ("download".equals(action)) {
            if (download != null || source == null) {
                reply.send(null, "download");
                return;
            }
            String fileQuery = input.optString("fileQuery", "");
            download = new Download(
                    source,
                    fileQuery.isEmpty() ? input.getString("attachment") : null,
                    fileQuery.isEmpty() ? null : fileQuery,
                    reply);
            try {
                saver.launch(input.getString("name"));
            } catch (ActivityNotFoundException | SecurityException e) {
                download = null;
                reply.send(null, "download");
            }
            return;
        }
        pool.execute(() -> {
            try {
                switch (action) {
                    case "appInfo" -> {
                        PackageManager manager = getPackageManager();
                        reply.send(new JSONObject()
                                .put("name", getApplicationInfo().loadLabel(manager).toString())
                                .put("version", manager.getPackageInfo(getPackageName(), 0).versionName), null);
                    }
                    case "restore" -> reply.send(connect(store.load()), null);
                    case "pair" -> {
                        JSONObject saved = Desktop.pair(input.getString("code"), input.getString("name"));
                        try {
                            store.save(saved);
                        } catch (Exception e) {
                            reply.send(saved.optString("pairingRef", null), "pairingStorage");
                            return;
                        }
                        reply.send(connect(saved), null);
                    }
                    case "forget" -> {
                        if (source != null) source.close();
                        uploads.values().forEach(body -> body.accept(null));
                        desktop = null;
                        store.forget();
                        reply.send(true, null);
                    }
                    case "request", "upload" -> {
                        String path = input.getString("path");
                        JSONObject result;
                        if ("upload".equals(action)) {
                            UploadBody body = new UploadBody(input.getString("type"), ignored -> reply.pull());
                            uploads.put(reply.id, body);
                            try {
                                result = source.send(path, body);
                            } finally {
                                uploads.remove(reply.id);
                            }
                        } else {
                            result = source.request(path, input.optString("body", null));
                        }
                        if (source != desktop) throw new IllegalStateException();
                        reply.send(result, null);
                    }
                    default -> reply.send(null, "invalid");
                }
            } catch (UploadBody.ReadFailure e) {
                reply.send(null, "upload");
            } catch (SSLException e) {
                reply.send(null, "certificate");
            } catch (Desktop.PairingUnavailable e) {
                reply.send(e.address, "unreachable");
            } catch (Desktop.PairingRejected e) {
                reply.send(null, "expired");
            } catch (Desktop.PairingInterrupted e) {
                reply.send(e.pairingRef, "pairingInterrupted");
            } catch (ConnectException | NoRouteToHostException e) {
                reply.send(null, "unreachable");
            } catch (IllegalArgumentException e) {
                reply.send(null, "invalid");
            } catch (Exception e) {
                reply.send(null, "restore".equals(action) || "forget".equals(action) ? "storage" : "network");
            }
        });
    }

    private final class Reply {
        final long id;
        final JavaScriptReplyProxy proxy;
        Reply(long id, JavaScriptReplyProxy proxy) { this.id = id; this.proxy = proxy; }

        void pull() {
            post(null, null, true);
        }

        void send(Object value, String error) {
            post(value, error, false);
        }

        private void post(Object value, String error, boolean pull) {
            try {
                JSONObject message = new JSONObject().put("id", id).put("value", value).put("error", error);
                if (pull) message.put("pull", true);
                String data = message.toString();
                runOnUiThread(() -> {
                    if (pairReply == this) pairReply = null;
                    if (!isDestroyed() && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
                        proxy.postMessage(data);
                    }
                });
            } catch (JSONException impossible) {
                throw new IllegalStateException(impossible);
            }
        }
    }

    @Override protected void onPause() {
        web.onPause();
        super.onPause();
    }

    @Override protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override protected void onDestroy() {
        if (desktop != null) desktop.close();
        pool.shutdownNow();
        if (web != null) web.destroy();
        super.onDestroy();
    }
}
