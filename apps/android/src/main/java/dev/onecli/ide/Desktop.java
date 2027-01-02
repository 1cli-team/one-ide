package dev.onecli.ide;

import java.io.IOException;
import java.net.ConnectException;
import java.net.NoRouteToHostException;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import javax.net.ssl.SSLContext;
import javax.net.ssl.X509TrustManager;
import okhttp3.ConnectionSpec;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import okhttp3.TlsVersion;
import org.json.JSONObject;

/** Native transport for the existing mobile listener. Each client belongs to one pinned endpoint. */
final class Desktop implements AutoCloseable {
    private static final MediaType JSON = MediaType.get("application/json");
    private final HttpUrl endpoint;
    private final OkHttpClient reads;
    private final OkHttpClient snapshots;
    private final OkHttpClient writes;
    private final String token;
    private final Consumer<Desktop> onRevoked;
    private final AtomicBoolean revoked = new AtomicBoolean();
    private volatile boolean closed;

    Desktop(JSONObject saved) throws Exception {
        this(saved, ignored -> {});
    }

    Desktop(JSONObject saved, Consumer<Desktop> onRevoked) throws Exception {
        this.onRevoked = onRevoked;
        endpoint = HttpUrl.get("https://" + saved.getString("address") + "/");
        token = saved.optString("token");
        X509TrustManager trust = new PinnedCertificate(saved.getString("pin"));
        SSLContext tls = SSLContext.getInstance("TLS");
        tls.init(null, new X509TrustManager[] {trust}, null);
        reads = new OkHttpClient.Builder()
                .sslSocketFactory(tls.getSocketFactory(), trust)
                .connectionSpecs(Collections.singletonList(new ConnectionSpec.Builder(ConnectionSpec.MODERN_TLS)
                        .tlsVersions(TlsVersion.TLS_1_3).build()))
                .proxy(Proxy.NO_PROXY)
                .followRedirects(false).followSslRedirects(false)
                .connectTimeout(8, TimeUnit.SECONDS).readTimeout(120, TimeUnit.SECONDS)
                .build();
        // A silent socket must not stall foreground polling for the full file
        // transfer timeout. Limit idle reads, not the size or duration of a snapshot.
        snapshots = reads.newBuilder().readTimeout(12, TimeUnit.SECONDS).build();
        // Share the pool and dispatcher. Never replay an invitation or mutation.
        writes = reads.newBuilder().retryOnConnectionFailure(false).build();
    }

    // A late 401 must never invalidate a newer pairing at the same address.
    boolean matches(JSONObject saved) {
        return !token.isEmpty() && token.equals(saved.optString("token"));
    }

    static final class PairingUnavailable extends IOException {
        final String address;

        PairingUnavailable(String address, IOException cause) {
            super("Pairing endpoint unavailable", cause);
            this.address = address;
        }
    }

    // A rejected code or receipt is final. An interrupted reply may still require an ID check.
    static final class PairingRejected extends IOException {}

    static final class PairingInterrupted extends IOException {
        final String pairingRef;

        PairingInterrupted(String pairingRef, Exception cause) {
            super("Pairing reply interrupted", cause);
            this.pairingRef = pairingRef;
        }
    }

    static JSONObject pair(String invitation, String name) throws Exception {
        return beginPairing(invitation, name).finish();
    }

    // Keep provisional credentials private until the same pinned client has
    // finished the exchange. Closing an unfinished pairing never sends a write.
    static final class Pairing implements AutoCloseable {
        private final Desktop client;
        private final JSONObject saved;
        private final boolean needsConfirmation;

        private Pairing(Desktop client, JSONObject saved, boolean needsConfirmation) {
            this.client = client;
            this.saved = saved;
            this.needsConfirmation = needsConfirmation;
        }

        JSONObject finish() throws Exception {
            if (client.closed) throw new IllegalStateException();
            try {
                if (needsConfirmation) client.confirmPairing(saved);
                return saved;
            } finally {
                close();
            }
        }

        @Override public void close() {
            if (!client.closed) client.close();
        }
    }

    static Pairing beginPairing(String invitation, String name) throws Exception {
        String[] parts = invitation.trim().split(":", -1);
        if (parts.length != 6 || !parts[0].equals("oneide") || !parts[1].equals("1")
                || !privateAddress(parts[2]) || !parts[3].matches("[1-9][0-9]{3,4}")
                || Integer.parseInt(parts[3]) < 1024 || Integer.parseInt(parts[3]) > 65535
                || !parts[4].matches("[a-zA-Z0-9_-]{43}") || !parts[5].matches("[A-Z2-7]{26,64}")
                || name.trim().isEmpty()) throw new IllegalArgumentException();
        String address = parts[2] + ":" + parts[3];
        JSONObject saved = new JSONObject().put("address", address).put("pin", parts[4]);
        JSONObject body = new JSONObject().put("code", parts[5]).put("name", name.trim()).put("confirm", true);
        Desktop candidate = new Desktop(saved);
        try (Response response = candidate.submitPairing(body)) {
            if (response.code() == 401) throw new PairingRejected();
            boolean confirm = response.code() == 202;
            if (!confirm && response.code() != 200) throw new IOException();
            try {
                JSONObject receipt = new JSONObject(response.body().string());
                String token = receipt.getString("token");
                if (token.isEmpty()) throw new IOException();
                saved.put("token", token);
                // Older desktops complete pairing with 200 and may omit the display ID.
                String ref = receipt.optString("pairingRef");
                if (ref.matches("[A-Z2-7]{8}")) saved.put("pairingRef", ref);
            } catch (IOException | org.json.JSONException e) {
                throw new PairingInterrupted(null, e);
            }
            return new Pairing(candidate, saved, confirm);
        } catch (Exception e) {
            candidate.close();
            throw e;
        }
    }

    private Response submitPairing(JSONObject body) throws IOException {
        // After submission the QR may be consumed even if no reply arrives.
        AtomicBoolean submitted = new AtomicBoolean();
        OkHttpClient pairing = writes.newBuilder().eventListener(new okhttp3.EventListener() {
            @Override public void requestBodyEnd(okhttp3.Call call, long byteCount) {
                submitted.set(true);
            }
        }).build();
        Request request = new Request.Builder().url(endpoint.newBuilder().addPathSegment("pair").build())
                .post(RequestBody.create(body.toString(), JSON)).build();
        try {
            return pairing.newCall(request).execute();
        } catch (IOException e) {
            if (submitted.get()) throw new PairingInterrupted(null, e);
            // Only the validated endpoint is suitable for display, never the invitation.
            if (e instanceof ConnectException || e instanceof NoRouteToHostException || e instanceof SocketTimeoutException)
                throw new PairingUnavailable(endpoint.host() + ":" + endpoint.port(), e);
            throw e;
        }
    }

    private void confirmPairing(JSONObject saved) throws Exception {
        Request confirm = new Request.Builder().url(endpoint.newBuilder().addPathSegments("pair/confirm").build())
                .header("Authorization", "Bearer " + saved.getString("token"))
                .post(RequestBody.create("{}", JSON)).build();
        int status;
        try (Response response = writes.newCall(confirm).execute()) {
            status = response.code();
        } catch (IOException e) {
            // The desktop might already have recorded this ID. Never retry a write.
            throw new PairingInterrupted(saved.optString("pairingRef", null), e);
        }
        if (status == 401) throw new PairingRejected();
        if (status != 204) throw new IOException();
    }

    private static boolean privateAddress(String host) {
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4) return false;
        for (String part : parts) {
            if (!part.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(part) > 255) return false;
        }
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        return a == 10 || a == 127 || (a == 192 && b == 168)
                || (a == 172 && b >= 16 && b <= 31) || (a == 100 && b >= 64 && b <= 127);
    }

    private Response execute(String path, RequestBody body) throws IOException {
        return execute(path, body, null);
    }

    private Response execute(String path, RequestBody body, String range) throws IOException {
        if (closed) throw new IOException();
        // Never resolve a caller-supplied URL against a base with a bearer token.
        if (!path.matches("/[a-z/]+(\\?[^#\\r\\n]*)?")) throw new IllegalArgumentException();
        HttpUrl url = HttpUrl.get(endpoint.toString() + path.substring(1));
        Request.Builder request = new Request.Builder().url(url);
        if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
        if (range != null && !range.isEmpty() && range.matches("bytes=[0-9, -]+")) {
            request.header("Range", range);
        }
        // Let the desktop check access before pulling the first file chunk from WebView.
        if (body instanceof UploadBody) request.header("Expect", "100-continue");
        if (body != null) request.post(body);
        OkHttpClient client = body != null ? writes : "/state".equals(url.encodedPath()) ? snapshots : reads;
        Response response = client.newCall(request.build()).execute();
        // Files and attachments bypass the JSON bridge. Observe a paired 401
        // here, before a stream reader converts it to a generic I/O error.
        if (response.code() == 401 && !token.isEmpty() && revoked.compareAndSet(false, true)) {
            onRevoked.accept(this);
        }
        return response;
    }

    // The caller owns the stream. Only raster images may enter the WebView origin.
    ResponseBody openAttachment(String id, boolean download) throws IOException {
        if (!id.matches("[A-Z0-9]{16,64}(\\.[a-z0-9]{1,12})?")) throw new IllegalArgumentException();
        Response response = execute("/attachments?id=" + id + (download ? "&download=1" : ""), null);
        String type = response.header("Content-Type", "");
        if (closed || response.code() != 200 || (!download && !type.matches("image/(png|jpeg|webp|gif)"))) {
            response.close();
            throw new IOException("Attachment unavailable");
        }
        return response.body();
    }

    // The caller owns the response stream. Supports HTTP Range for audio/video scrubbing.
    Response openProjectFile(String query, String range) throws IOException {
        if (query == null || query.isEmpty() || query.indexOf('\r') >= 0 || query.indexOf('\n') >= 0) {
            throw new IllegalArgumentException();
        }
        Response response = execute("/projects/file?" + query, null, range);
        int code = response.code();
        if (closed || (code != 200 && code != 206)) {
            response.close();
            throw new IOException("Project file unavailable");
        }
        return response;
    }

    JSONObject request(String path, String body) throws Exception {
        return send(path, body == null ? null : RequestBody.create(body, JSON));
    }

    JSONObject send(String path, RequestBody body) throws Exception {
        if (path.startsWith("/pair") || path.startsWith("/attachments")) throw new IllegalArgumentException();
        try (Response response = execute(path, body)) {
            return new JSONObject().put("status", response.code()).put("data", response.body().string());
        }
    }

    @Override public void close() {
        closed = true;
        reads.dispatcher().cancelAll();
        reads.connectionPool().evictAll();
    }

    // OkHttp still checks the IP subjectAltName. The invitation pins the exact self-signed leaf.
    private static final class PinnedCertificate implements X509TrustManager {
        private final byte[] pin;

        PinnedCertificate(String fingerprint) {
            pin = Base64.getUrlDecoder().decode(fingerprint);
        }

        @Override public void checkServerTrusted(X509Certificate[] chain, String authType)
                throws CertificateException {
            if (chain == null || chain.length == 0) throw new CertificateException();
            X509Certificate leaf = chain[0];
            leaf.checkValidity();
            try {
                if (!MessageDigest.isEqual(pin, MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded()))) {
                    throw new CertificateException();
                }
            } catch (GeneralSecurityException e) {
                throw new CertificateException(e);
            }
        }

        @Override public void checkClientTrusted(X509Certificate[] chain, String authType)
                throws CertificateException { throw new CertificateException(); }

        @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
    }
}
