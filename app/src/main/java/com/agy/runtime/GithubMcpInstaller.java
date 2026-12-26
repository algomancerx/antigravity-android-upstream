package com.agy.runtime;

import android.content.Context;
import android.system.Os;
import android.util.Log;

import com.agy.install.EnvPaths;
import com.agy.util.IoUtil;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Downloads and installs the native {@code linux_arm64} {@code github-mcp-server}
 * binary into {@code $PREFIX/bin/github-mcp-server} when missing so Android
 * never needs Docker to run the GitHub MCP server.
 */
public final class GithubMcpInstaller {

    private static final String TAG = "GithubMcpInstaller";
    private static final String LATEST_RELEASE_API =
            "https://api.github.com/repos/github/github-mcp-server/releases/latest";
    private static final String USER_AGENT = "Antigravity-Android";
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final int MAX_REDIRECTS = 5;

    private static final AtomicBoolean INSTALLING = new AtomicBoolean(false);

    private GithubMcpInstaller() {
    }

    public static File binaryFile(File prefix) {
        return new File(new File(prefix, "bin"), McpConfigNormalizer.GITHUB_MCP_BINARY_NAME);
    }

    public static boolean isInstalled(File prefix) {
        if (prefix == null) {
            return false;
        }
        File bin = binaryFile(prefix);
        return bin.isFile() && bin.length() > 0L && bin.canExecute();
    }

    public static void installInBackground(final Context appContext) {
        if (appContext == null) {
            return;
        }
        final File prefix = EnvPaths.prefix(appContext);
        if (!INSTALLING.compareAndSet(false, true)) {
            Log.d(TAG, "github-mcp-server install already in progress");
            return;
        }
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    installSync(prefix);
                } catch (Throwable t) {
                    Log.w(TAG, "background github-mcp-server install failed: " + t.getMessage());
                } finally {
                    INSTALLING.set(false);
                }
            }
        }, "GithubMcpInstaller");
        thread.setDaemon(true);
        thread.start();
    }

    private static final byte[] RESOLV_TARGET = "/etc/resolv.conf".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
    private static final byte[] RESOLV_REPLACEMENT = "etc//resolv.conf".getBytes(java.nio.charset.StandardCharsets.US_ASCII);
    private static final int RESOLV_SCAN_BUFFER_SIZE = 64 * 1024;

    private static File resolvStampFile(File binary) {
        return new File(binary.getParentFile(), "." + binary.getName() + ".resolv.stamp");
    }

    private static String binarySignature(File binary) {
        return binary.length() + ":" + binary.lastModified();
    }

    private static boolean hasValidResolvStamp(File binary, String sig) {
        File stamp = resolvStampFile(binary);
        if (!stamp.isFile()) {
            return false;
        }
        try (FileInputStream in = new FileInputStream(stamp)) {
            return sig.equals(IoUtil.readAll(in, "UTF-8").trim());
        } catch (Exception ignored) {
            return false;
        }
    }

    private static void writeResolvStamp(File binary, String sig) {
        try {
            com.agy.util.AtomicFileWriter.writeText(resolvStampFile(binary), sig + "\n");
        } catch (Throwable ignored) {
        }
    }

    public static boolean installSync(File prefix) {
        if (prefix == null) {
            return false;
        }
        if (isInstalled(prefix)) {
            patchResolvConfIfNeeded(binaryFile(prefix));
            return true;
        }

        File binDir = new File(prefix, "bin");
        if (!binDir.isDirectory() && !binDir.mkdirs()) {
            Log.w(TAG, "cannot create bin dir: " + binDir);
            return false;
        }
        File tmpRoot = new File(prefix, "tmp");
        if (!tmpRoot.isDirectory() && !tmpRoot.mkdirs()) {
            Log.w(TAG, "cannot create tmp dir: " + tmpRoot);
            return false;
        }

        File archive = new File(tmpRoot, "github-mcp-server.tar.gz");
        File extractDir = new File(tmpRoot, "github-mcp-server-extract");
        File staging = new File(binDir, "." + McpConfigNormalizer.GITHUB_MCP_BINARY_NAME + ".tmp");
        File target = binaryFile(prefix);

        try {
            String downloadUrl = resolveLinuxArm64AssetUrl();
            if (downloadUrl == null || downloadUrl.isEmpty()) {
                Log.w(TAG, "no linux_arm64 release asset found for github-mcp-server");
                return false;
            }
            Log.i(TAG, "downloading github-mcp-server from " + downloadUrl);
            downloadToFile(downloadUrl, archive);

            deleteRecursive(extractDir);
            if (!extractDir.mkdirs()) {
                Log.w(TAG, "cannot create extract dir: " + extractDir);
                return false;
            }
            if (!extractTarGz(prefix, archive, extractDir)) {
                Log.w(TAG, "failed extracting github-mcp-server archive");
                return false;
            }

            File extracted = findBinary(extractDir, McpConfigNormalizer.GITHUB_MCP_BINARY_NAME);
            if (extracted == null || !isElfBinary(extracted)) {
                Log.w(TAG, "extracted github-mcp-server binary missing or invalid ELF");
                return false;
            }

            copyFile(extracted, staging);
            patchResolvConfIfNeeded(staging);
            setExecutable(staging);

            if (!staging.renameTo(target)) {
                if (!target.delete() || !staging.renameTo(target)) {
                    Log.w(TAG, "failed moving staged binary into " + target);
                    return false;
                }
            }
            setExecutable(target);
            Log.i(TAG, "installed native github-mcp-server to " + target);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "failed installing github-mcp-server: " + e.getMessage());
            return false;
        } finally {
            IoUtil.deleteQuietly(archive);
            IoUtil.deleteQuietly(staging);
            deleteRecursive(extractDir);
        }
    }

    /**
     * Redirects Go's hardcoded "/etc/resolv.conf" (missing on Android -> [::1]:53)
     * to the relative "etc//resolv.conf" (same 16-byte length) maintained by
     * {@link NetworkConfigWriter} under {@code $HOME/etc/resolv.conf}.
     */
    public static boolean patchResolvConfIfNeeded(File binary) {
        if (binary == null || !binary.isFile() || binary.length() < RESOLV_TARGET.length) {
            return false;
        }
        String sig = binarySignature(binary);
        if (hasValidResolvStamp(binary, sig)) {
            return false;
        }
        try {
            byte[] buf = new byte[RESOLV_SCAN_BUFFER_SIZE];
            final int targetLen = RESOLV_TARGET.length;
            final int overlap = targetLen - 1;
            final byte firstByte = RESOLV_TARGET[0];
            long filePos = 0L;
            int carry = 0;
            List<Long> matchOffsets = null;
            try (FileInputStream in = new FileInputStream(binary)) {
                while (true) {
                    int n = in.read(buf, carry, buf.length - carry);
                    if (n < 0) {
                        break;
                    }
                    int total = carry + n;
                    if (total < targetLen) {
                        carry = total;
                        continue;
                    }
                    int searchLimit = total - targetLen;
                    int i = 0;
                    while (i <= searchLimit) {
                        if (buf[i] == firstByte && matchesAt(buf, i, RESOLV_TARGET)) {
                            if (matchOffsets == null) {
                                matchOffsets = new ArrayList<>();
                            }
                            matchOffsets.add(filePos + i);
                            i += targetLen;
                        } else {
                            i++;
                        }
                    }
                    int keepFrom = Math.max(i, total - overlap);
                    int nextCarry = total - keepFrom;
                    if (nextCarry > 0) {
                        System.arraycopy(buf, keepFrom, buf, 0, nextCarry);
                    }
                    filePos += keepFrom;
                    carry = nextCarry;
                }
            }
            if (matchOffsets == null) {
                writeResolvStamp(binary, sig);
                return false;
            }
            try (RandomAccessFile raf = new RandomAccessFile(binary, "rw")) {
                for (long offset : matchOffsets) {
                    raf.seek(offset);
                    raf.write(RESOLV_REPLACEMENT);
                }
                raf.getFD().sync();
            }
            setExecutable(binary);
            writeResolvStamp(binary, binarySignature(binary));
            Log.i(TAG, "patched " + matchOffsets.size() + " /etc/resolv.conf reference(s) -> etc//resolv.conf in " + binary);
            return true;
        } catch (Exception e) {
            Log.w(TAG, "failed patching resolv.conf in " + binary + ": " + e.getMessage());
            return false;
        }
    }

    private static boolean matchesAt(byte[] buf, int offset, byte[] target) {
        for (int j = 1; j < target.length; j++) {
            if (buf[offset + j] != target[j]) {
                return false;
            }
        }
        return true;
    }

    private static String resolveLinuxArm64AssetUrl() throws Exception {
        HttpURLConnection conn = openWithRedirects(LATEST_RELEASE_API, "application/vnd.github+json");
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("GitHub API HTTP " + code);
            }
            String body;
            try (InputStream in = conn.getInputStream()) {
                body = IoUtil.readAll(in, "UTF-8");
            }
            JSONObject release = new JSONObject(body);
            JSONArray assets = release.optJSONArray("assets");
            if (assets == null) {
                return null;
            }
            for (int i = 0; i < assets.length(); i++) {
                JSONObject asset = assets.optJSONObject(i);
                if (asset == null) {
                    continue;
                }
                String name = asset.optString("name", "").toLowerCase(Locale.US);
                if (name.contains("linux")
                        && (name.contains("arm64") || name.contains("aarch64"))
                        && name.endsWith(".tar.gz")) {
                    String url = asset.optString("browser_download_url", "").trim();
                    if (!url.isEmpty()) {
                        return url;
                    }
                }
            }
            return null;
        } finally {
            conn.disconnect();
        }
    }

    private static void downloadToFile(String url, File dest) throws Exception {
        HttpURLConnection conn = openWithRedirects(url, "application/octet-stream");
        try {
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                throw new IOException("download HTTP " + code);
            }
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(dest)) {
                IoUtil.pipe(in, out);
                out.flush();
            }
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection openWithRedirects(String initialUrl, String accept)
            throws IOException {
        String currentUrl = initialUrl;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            conn.setRequestProperty("Accept", accept);
            int code = conn.getResponseCode();
            if (code == HttpURLConnection.HTTP_MOVED_PERM
                    || code == HttpURLConnection.HTTP_MOVED_TEMP
                    || code == HttpURLConnection.HTTP_SEE_OTHER
                    || code == 307
                    || code == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.trim().isEmpty()) {
                    throw new IOException("redirect missing Location header");
                }
                currentUrl = new URL(new URL(currentUrl), location.trim()).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("too many redirects");
    }

    private static boolean extractTarGz(File prefix, File archive, File extractDir) throws Exception {
        String tarBin = EnvPaths.TAR;
        File prefixTar = new File(new File(prefix, "bin"), "tar");
        if (!new File(tarBin).canExecute() && prefixTar.canExecute()) {
            tarBin = prefixTar.getAbsolutePath();
        }
        ProcessBuilder pb = new ProcessBuilder(
                tarBin, "-xzf", archive.getAbsolutePath(), "-C", extractDir.getAbsolutePath());
        if (prefixTar.getAbsolutePath().equals(tarBin)) {
            pb.environment().put("LD_LIBRARY_PATH", new File(prefix, "lib").getAbsolutePath());
        } else {
            pb.environment().remove("LD_LIBRARY_PATH");
            pb.environment().remove("LD_PRELOAD");
        }
        Process p = pb.start();
        if (!p.waitFor(60, TimeUnit.SECONDS)) {
            p.destroyForcibly();
            return false;
        }
        return p.exitValue() == 0;
    }

    private static File findBinary(File dir, String name) {
        File[] children = dir.listFiles();
        if (children == null) {
            return null;
        }
        for (File child : children) {
            if (child.isFile() && name.equals(child.getName())) {
                return child;
            }
            if (child.isDirectory()) {
                File nested = findBinary(child, name);
                if (nested != null) {
                    return nested;
                }
            }
        }
        return null;
    }

    private static boolean isElfBinary(File file) {
        if (file == null || !file.isFile() || file.length() < 4L) {
            return false;
        }
        byte[] magic = new byte[4];
        try (FileInputStream in = new FileInputStream(file)) {
            if (in.read(magic) != 4) {
                return false;
            }
        } catch (IOException e) {
            return false;
        }
        return magic[0] == 0x7f && magic[1] == 'E' && magic[2] == 'L' && magic[3] == 'F';
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (FileInputStream in = new FileInputStream(src);
             FileOutputStream out = new FileOutputStream(dst)) {
            IoUtil.pipe(in, out);
            out.flush();
            out.getFD().sync();
        }
    }

    private static void setExecutable(File file) {
        file.setReadable(true, false);
        file.setExecutable(true, false);
        try {
            Os.chmod(file.getAbsolutePath(), 0755);
        } catch (Throwable ignored) {
        }
    }

    private static void deleteRecursive(File file) {
        if (file == null || !file.exists()) {
            return;
        }
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) {
                deleteRecursive(child);
            }
        }
        file.delete();
    }
}
