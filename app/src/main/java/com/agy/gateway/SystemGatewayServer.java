package com.agy.gateway;

import android.content.Context;
import android.system.Os;
import android.util.Log;

import com.agy.core.ApprovalActionReceiver;
import com.agy.core.VoiceForegroundService;
import com.agy.log.CrashRecorder;
import com.agy.log.LogRingBuffer;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;

/**
 * Lightweight embedded HTTP Server listening strictly on 127.0.0.1.
 * Zero external dependencies; exposes the Android System Gateway to the Linux/agent layer.
 * All endpoints require the per-session secret token written to logs/gateway.token (mode 0600)
 * via the X-AGY-Token HTTP header, and browser requests with an Origin header are rejected.
 */
public final class SystemGatewayServer {

    private static final String TAG = "SystemGateway";
    public static final int DEFAULT_PORT = 45160;
    public static final String TOKEN_HEADER = "X-AGY-Token";
    public static final String TOKEN_FILE_REL = "logs/gateway.token";
    private static final int CLIENT_SOCKET_TIMEOUT_MS = 30_000;
    private static final int FAST_POOL_SIZE = 8;
    private static final int POLL_POOL_SIZE = 16;
    private static final int POLL_QUEUE_CAPACITY = 32;
    private static volatile int activePort = DEFAULT_PORT;

    private final Context context;
    private volatile int port;
    private final GatewayDispatcher dispatcher;
    private final LogRingBuffer logBuffer;
    private final ExecutorService executor = Executors.newFixedThreadPool(FAST_POOL_SIZE);
    private final ThreadPoolExecutor pollExecutor = createPollExecutor();

    private volatile boolean running = false;
    private volatile String authToken;
    private ServerSocket serverSocket;
    private Thread acceptThread;

    public SystemGatewayServer(Context context, LogRingBuffer logBuffer) {
        this(context, logBuffer, DEFAULT_PORT);
    }

    public SystemGatewayServer(Context context, LogRingBuffer logBuffer, int port) {
        this.context = context;
        this.port = port;
        activePort = port;
        this.logBuffer = logBuffer;
        this.dispatcher = new GatewayDispatcher(context, logBuffer);
        this.authToken = createAuthToken();
    }

    public int getPort() {
        return port;
    }

    public static int getActivePort() {
        return activePort;
    }

    /** Returns the active per-session authentication token (never logged). */
    public String getAuthToken() {
        return authToken;
    }

    public synchronized void start() {
        if (running) return;
        running = true;
        final String sessionToken = createAuthToken();
        this.authToken = sessionToken;

        acceptThread = new Thread(() -> {
            try {
                try {
                    serverSocket = new ServerSocket();
                    serverSocket.setReuseAddress(true);
                    serverSocket.bind(new java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 50);
                } catch (IOException e) {
                    Log.w(TAG, "Port " + port + " in use, trying fallback " + (port + 2));
                    port = port + 2;
                    serverSocket = new ServerSocket();
                    serverSocket.setReuseAddress(true);
                    serverSocket.bind(new java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 50);
                }
                activePort = port;
                Log.i(TAG, "System Gateway listening on http://127.0.0.1:" + port + "/gateway (token auth enabled)");
                try {
                    File tokenFile = new File(context.getFilesDir(), TOKEN_FILE_REL);
                    writePrivateTokenFile(tokenFile, sessionToken);
                } catch (Throwable t) {
                    Log.w(TAG, "Failed to persist gateway auth token: " + t.getMessage());
                }
                try {
                    File pFile = new File(context.getFilesDir(), "logs/gateway.port");
                    if (pFile.getParentFile() != null) pFile.getParentFile().mkdirs();
                    com.agy.util.AtomicFileWriter.writeText(pFile, String.valueOf(port) + "\n");
                } catch (Throwable ignored) {}

                while (running && !serverSocket.isClosed()) {
                    try {
                        Socket client = serverSocket.accept();
                        client.setSoTimeout(CLIENT_SOCKET_TIMEOUT_MS);
                        executor.submit(() -> handleClient(client));
                    } catch (Exception e) {
                        if (!running) break;
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Gateway server bind failed on port " + port + ": " + e.getMessage());
            }
        }, "AgyGatewayServer");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    public synchronized void stop() {
        running = false;
        if (serverSocket != null) {
            try {
                serverSocket.close();
            } catch (Exception ignored) {}
        }
        if (acceptThread != null) {
            acceptThread.interrupt();
        }
        try {
            File tokenFile = new File(context.getFilesDir(), TOKEN_FILE_REL);
            if (tokenFile.exists()) {
                tokenFile.delete();
            }
            File portFile = new File(context.getFilesDir(), "logs/gateway.port");
            if (portFile.exists()) {
                portFile.delete();
            }
        } catch (Throwable ignored) {}
        dispatcher.releaseResources();
        executor.shutdownNow();
        pollExecutor.shutdownNow();
        Log.i(TAG, "System Gateway stopped.");
    }

    private static ThreadPoolExecutor createPollExecutor() {
        ThreadPoolExecutor exec = new ThreadPoolExecutor(
                POLL_POOL_SIZE,
                POLL_POOL_SIZE,
                30L,
                TimeUnit.SECONDS,
                new ArrayBlockingQueue<>(POLL_QUEUE_CAPACITY),
                new ThreadPoolExecutor.AbortPolicy());
        exec.allowCoreThreadTimeOut(true);
        return exec;
    }

    private void handleClient(Socket client) {
        Socket sock = client;
        InputStream in = null;
        OutputStream out = null;
        boolean handedOff = false;
        try {
            in = sock.getInputStream();
            out = sock.getOutputStream();

            // Read HTTP headers line by line from the raw stream
            String reqLine = readHeaderLine(in);
            if (reqLine == null) return;

            String[] parts = reqLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase();
            String path = parts[1];

            int contentLength = 0;
            String providedToken = null;
            boolean hasOriginHeader = false;
            String line;
            while ((line = readHeaderLine(in)) != null && !line.isEmpty()) {
                int colon = line.indexOf(':');
                if (colon <= 0) continue;
                String name = line.substring(0, colon).trim().toLowerCase();
                String value = line.substring(colon + 1).trim();
                if ("content-length".equals(name)) {
                    contentLength = Integer.parseInt(value);
                } else if ("x-agy-token".equals(name)) {
                    providedToken = value;
                } else if ("origin".equals(name)) {
                    hasOriginHeader = true;
                }
            }

            if (hasOriginHeader) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "forbidden origin");
                writeJsonResponse(out, 403, "Forbidden", err);
                return;
            }

            if (!matchesAuthToken(providedToken)) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "unauthorized");
                writeJsonResponse(out, 401, "Unauthorized", err);
                return;
            }

            if (contentLength < 0) {
                throw new IOException("Invalid Content-Length: " + contentLength);
            }
            if (contentLength > 4 * 1024 * 1024) {
                throw new IOException("Payload too large: " + contentLength);
            }

            int statusCode = 200;
            String statusText = "OK";
            JSONObject responseJson = new JSONObject();
            if (path.startsWith("/gateway/status")) {
                responseJson.put("ok", true);
                responseJson.put("status", "online");
                responseJson.put("port", port);
            } else if (path.startsWith("/gateway/logs")) {
                responseJson.put("ok", true);
                responseJson.put("logs", LogRingBuffer.toJsonArray(logBuffer.getRecent(50)));
            } else if (path.startsWith("/gateway/commands")) {
                responseJson.put("ok", true);
                responseJson.put("commands", com.agy.log.CommandHistory.toJsonArray(dispatcher.getCommandHistory().getRecent(20)));
            } else if (path.startsWith("/gateway/crash")) {
                JSONObject crash = CrashRecorder.getLatestCrash();
                responseJson.put("ok", true);
                responseJson.put("crash", crash != null ? crash : JSONObject.NULL);
            } else if ("GET".equals(method) && path.startsWith("/gateway/approval")) {
                String id = parseQueryParam(path, "id");
                long waitMs = parseLongQueryParam(path, "wait_ms", 0L);
                if (waitMs > 0L && id != null && !id.trim().isEmpty()) {
                    handedOff = submitApprovalPoll(sock, in, out, id, waitMs);
                    return;
                }
                responseJson = ApprovalActionReceiver.poll(context, id, 0L);
            } else if ("GET".equals(method) && path.startsWith("/gateway/voice/status")) {
                responseJson = VoiceForegroundService.getStatusJson();
            } else if ("POST".equals(method) && path.startsWith("/gateway")) {
                String bodyStr = "";
                if (contentLength > 0) {
                    byte[] payloadBytes = new byte[contentLength];
                    int read = 0;
                    while (read < contentLength) {
                        int r = in.read(payloadBytes, read, contentLength - read);
                        if (r == -1) break;
                        read += r;
                    }
                    if (read < contentLength) {
                        throw new IOException("Unexpected EOF while reading body: expected " + contentLength + ", got " + read);
                    }
                    bodyStr = new String(payloadBytes, StandardCharsets.UTF_8);
                }

                JSONObject req = !bodyStr.isEmpty() ? new JSONObject(bodyStr) : new JSONObject();
                String cmd = req.optString("command", "");
                JSONObject payload = req.optJSONObject("payload");
                if ("approval_poll".equals(cmd)) {
                    String id = payload != null ? payload.optString("id", "").trim() : "";
                    if (id.isEmpty() && payload != null) {
                        id = payload.optString("request_id", "").trim();
                    }
                    long waitMs = payload != null ? payload.optLong("wait_ms", 0L) : 0L;
                    if (waitMs > 0L && !id.isEmpty()) {
                        handedOff = submitApprovalPoll(sock, in, out, id, waitMs);
                        return;
                    }
                    responseJson = ApprovalActionReceiver.poll(context, id, 0L);
                } else {
                    responseJson = dispatcher.dispatch(cmd, payload);
                }
            } else {
                statusCode = 404;
                statusText = "Not Found";
                responseJson.put("ok", false);
                responseJson.put("error", "not found");
            }

            writeJsonResponse(out, statusCode, statusText, responseJson);
        } catch (Exception e) {
            Log.d(TAG, "client error: " + e.getMessage());
        } finally {
            if (!handedOff) {
                closeQuietly(in);
                closeQuietly(out);
                closeQuietly(sock);
            }
        }
    }

    private boolean submitApprovalPoll(Socket sock, InputStream in, OutputStream out, String id, long waitMs) throws IOException {
        try {
            pollExecutor.execute(() -> {
                try {
                    JSONObject resp = ApprovalActionReceiver.poll(context, id, waitMs);
                    writeJsonResponse(out, 200, "OK", resp);
                } catch (Exception e) {
                    Log.d(TAG, "approval poll client error: " + e.getMessage());
                } finally {
                    closeQuietly(in);
                    closeQuietly(out);
                    closeQuietly(sock);
                }
            });
            return true;
        } catch (RejectedExecutionException ree) {
            JSONObject err = new JSONObject();
            try {
                err.put("ok", false);
                err.put("error", "approval poll pool exhausted");
            } catch (Exception ignored) {}
            writeJsonResponse(out, 503, "Service Unavailable", err);
            return false;
        }
    }

    private static void closeQuietly(java.io.Closeable closeable) {
        if (closeable == null) return;
        try {
            closeable.close();
        } catch (IOException ignored) {}
    }

    private static void writeJsonResponse(OutputStream out, int statusCode, String statusText, JSONObject body) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + statusCode + " " + statusText + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Cache-Control: no-store\r\n"
                + "Content-Length: " + bytes.length + "\r\n"
                + "Connection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.UTF_8));
        out.write(bytes);
        out.flush();
    }

    private boolean matchesAuthToken(String candidate) {
        String expectedToken = this.authToken;
        if (expectedToken == null || expectedToken.isEmpty() || candidate == null || candidate.isEmpty()) {
            return false;
        }
        byte[] expected = expectedToken.getBytes(StandardCharsets.UTF_8);
        byte[] actual = candidate.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(expected, actual);
    }

    private static String createAuthToken() {
        byte[] random = new byte[32];
        new SecureRandom().nextBytes(random);
        char[] hex = "0123456789abcdef".toCharArray();
        char[] encoded = new char[random.length * 2];
        for (int i = 0; i < random.length; i++) {
            int value = random[i] & 0xff;
            encoded[i * 2] = hex[value >>> 4];
            encoded[i * 2 + 1] = hex[value & 0x0f];
        }
        return new String(encoded);
    }

    private static void writePrivateTokenFile(File target, String token) throws IOException {
        File dir = target.getParentFile();
        if (dir != null && !dir.exists() && !dir.mkdirs()) {
            throw new IOException("Unable to create token directory: " + dir);
        }
        if (dir != null) {
            try {
                Os.chmod(dir.getAbsolutePath(), 0700);
            } catch (Throwable ignored) {}
        }
        File tmp = new File(dir, target.getName() + ".tmp");
        if (tmp.exists()) {
            tmp.delete();
        }
        if (!tmp.createNewFile()) {
            throw new IOException("Unable to create temp token file: " + tmp);
        }
        enforceOwnerOnly(tmp);
        try (FileOutputStream fos = new FileOutputStream(tmp)) {
            fos.write((token + "\n").getBytes(StandardCharsets.UTF_8));
            fos.flush();
            fos.getFD().sync();
        } catch (IOException e) {
            tmp.delete();
            throw e;
        }
        enforceOwnerOnly(tmp);
        if (!tmp.renameTo(target)) {
            if (target.delete() && tmp.renameTo(target)) {
                enforceOwnerOnly(target);
                return;
            }
            tmp.delete();
            throw new IOException("Unable to atomically move token file into place: " + target);
        }
        enforceOwnerOnly(target);
    }

    private static void enforceOwnerOnly(File file) {
        try {
            Os.chmod(file.getAbsolutePath(), 0600);
        } catch (Throwable ignored) {}
        file.setReadable(false, false);
        file.setWritable(false, false);
        file.setExecutable(false, false);
        file.setReadable(true, true);
        file.setWritable(true, true);
    }

    private static final int MAX_HEADER_LINE_BYTES = 8192;

    private static String readHeaderLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\r') {
                continue;
            }
            if (b == '\n') {
                break;
            }
            if (baos.size() >= MAX_HEADER_LINE_BYTES) {
                throw new IOException("HTTP header line exceeded limit of " + MAX_HEADER_LINE_BYTES + " bytes");
            }
            baos.write(b);
        }
        if (b == -1 && baos.size() == 0) {
            return null;
        }
        return baos.toString("UTF-8");
    }

    private static String parseQueryParam(String path, String key) {
        if (path == null || key == null) {
            return "";
        }
        int q = path.indexOf('?');
        if (q < 0 || q + 1 >= path.length()) {
            return "";
        }
        String query = path.substring(q + 1);
        String[] pairs = query.split("&");
        for (String pair : pairs) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            String v = eq >= 0 ? pair.substring(eq + 1) : "";
            try {
                k = URLDecoder.decode(k, "UTF-8");
                if (key.equals(k)) {
                    return URLDecoder.decode(v, "UTF-8");
                }
            } catch (Exception ignored) {
            }
        }
        return "";
    }

    private static long parseLongQueryParam(String path, String key, long fallback) {
        String raw = parseQueryParam(path, key);
        if (raw == null || raw.isEmpty()) {
            return fallback;
        }
        try {
            return Long.parseLong(raw.trim());
        } catch (NumberFormatException e) {
            return fallback;
        }
    }
}
