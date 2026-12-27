package dev.onecli.ide;

import java.io.IOException;
import java.io.InterruptedIOException;
import java.util.Base64;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import okhttp3.MediaType;
import okhttp3.RequestBody;
import okio.BufferedSink;

/** Backpressure comes from OkHttp: request one WebView chunk only when ready to write it. */
final class UploadBody extends RequestBody {
    private static final int MAX_CHUNK = 64 * 1024;
    private final MediaType type;
    private final Consumer<UploadBody> pull;
    private final ArrayBlockingQueue<String> chunks = new ArrayBlockingQueue<>(1);
    private volatile boolean cancelled;

    UploadBody(String contentType, Consumer<UploadBody> pull) {
        if (!contentType.startsWith("multipart/form-data; boundary=")) throw new IllegalArgumentException();
        this.type = MediaType.get(contentType);
        this.pull = pull;
    }

    @Override public MediaType contentType() { return type; }
    @Override public boolean isOneShot() { return true; }

    // Called on the UI thread. Empty means EOF, null indicates a failed file read.
    void accept(String data) {
        if (data == null || data.length() > (MAX_CHUNK + 2) / 3 * 4 || !chunks.offer(data)) {
            cancelled = true;
            chunks.offer("");
        }
    }

    static final class ReadFailure extends IOException {}

    @Override public void writeTo(BufferedSink sink) throws IOException {
        try {
            while (true) {
                if (cancelled) throw new ReadFailure();
                pull.accept(this);
                String chunk = chunks.poll(30, TimeUnit.SECONDS);
                if (chunk == null || cancelled) throw new ReadFailure();
                if (chunk.isEmpty()) return;
                byte[] bytes = Base64.getDecoder().decode(chunk);
                if (bytes.length > MAX_CHUNK) throw new ReadFailure();
                sink.write(bytes);
            }
        } catch (IllegalArgumentException e) {
            throw new ReadFailure();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new InterruptedIOException();
        }
    }
}
