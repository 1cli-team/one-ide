package dev.onecli.ide;

import java.io.IOException;
import java.io.OutputStream;
import java.net.Proxy;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Base64;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.X509TrustManager;
import okhttp3.ConnectionSpec;
import okhttp3.HttpUrl;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.TlsVersion;
import org.json.JSONObject;

/** Native transport for the existing mobile listener. Each client belongs to one pinned endpoint. */
final class Desktop implements AutoCloseable {
    private static final MediaType JSON = MediaType.get("application/json");
    private final HttpUrl endpoint;
    private final OkHttpClient reads;
    private final OkHttpClient writes;
    private final String token;
    private volatile boolean closed;

    Desktop(JSONObject saved) throws Exception {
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
        // Share the pool and dispatcher. A GET can recover a stale socket after
        // desktop restart. Never replay an invitation or mutation on failure.
        writes = reads.newBuilder().retryOnConnectionFailure(false).build();
    }

    static JSONObject pair(String invitation, String name) throws Exception {
        String[] parts = invitation.trim().split(":", -1);
        if (parts.length != 6 || !parts[0].equals("oneide") || !parts[1].equals("1")
                || !privateAddress(parts[2]) || !parts[3].matches("[1-9][0-9]{3,4}")
                || Integer.parseInt(parts[3]) < 1024 || Integer.parseInt(parts[3]) > 65535
                || !parts[4].matches("[a-zA-Z0-9_-]{43}") || !parts[5].matches("[A-Z2-7]{26,64}")
                || name.trim().isEmpty()) throw new IllegalArgumentException();
        JSONObject saved = new JSONObject().put("address", parts[2] + ":" + parts[3]).put("pin", parts[4]);
        JSONObject body = new JSONObject().put("code", parts[5]).put("name", name.trim());
        try (Desktop candidate = new Desktop(saved);
             Response response = candidate.execute("/pair", body.toString())) {
            if (response.code() == 401) throw new IOException("expired");
            if (!response.isSuccessful()) throw new IOException();
            String token = new JSONObject(response.body().string()).getString("token");
            if (token.isEmpty()) throw new IOException();
            return saved.put("token", token);
        }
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

    private Response execute(String path, String body) throws IOException {
        if (closed) throw new IOException();
        // Never resolve a caller-supplied URL against a base with a bearer token.
        if (!path.matches("/[a-z/]+(\\?[^#\\r\\n]*)?")) throw new IllegalArgumentException();
        HttpUrl url = HttpUrl.get(endpoint.toString() + path.substring(1));
        Request.Builder request = new Request.Builder().url(url);
        if (!token.isEmpty()) request.header("Authorization", "Bearer " + token);
        if (body != null) request.post(RequestBody.create(body, JSON));
        return (body == null ? reads : writes).newCall(request.build()).execute();
    }

    void download(String path, OutputStream out) throws IOException {
        if (!path.startsWith("/attachments?")) throw new IllegalArgumentException();
        try (Response response = execute(path, null)) {
            if (!response.isSuccessful()) throw new IOException();
            byte[] buffer = new byte[32768];
            var input = response.body().byteStream();
            for (int count; (count = input.read(buffer)) != -1;) out.write(buffer, 0, count);
        }
    }

    JSONObject request(String path, String body) throws Exception {
        if (path.startsWith("/pair")) throw new IllegalArgumentException();
        try (Response response = execute(path, body)) {
            JSONObject result = new JSONObject().put("status", response.code());
            if (path.startsWith("/attachments?") && response.isSuccessful()) {
                return result.put("mime", response.header("Content-Type"))
                        .put("data", Base64.getEncoder().encodeToString(response.body().bytes()));
            }
            return result.put("data", response.body().string());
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
