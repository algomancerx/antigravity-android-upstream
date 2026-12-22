package com.agy.runtime;

import android.util.Log;

import com.agy.util.ShellQuote;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;

/**
 * Wraps dynamically linked glibc {@code linux_arm64} plugin CLI binaries so they
 * execute through Antigravity's bundled glibc loader on Android Bionic.
 *
 * <p>Google Workspace plugins (e.g. {@code gsheets}, {@code gdocs},
 * {@code gcalendar}) download {@code linux_arm64} ELF binaries whose
 * {@code PT_INTERP} is {@code /lib/ld-linux-aarch64.so.1}, which does not exist
 * on Android. This helper detects those binaries by inspecting their ELF header,
 * moves the original binary to {@code <name>.real}, and writes an executable
 * {@code /system/bin/sh} wrapper that strips Bionic's {@code LD_PRELOAD} /
 * {@code LD_LIBRARY_PATH} and invokes the bundled loader.
 */
public final class PluginCliWrapper {

    private static final String TAG = "PluginCliWrapper";
    private static final String REAL_SUFFIX = ".real";
    private static final String WRAPPER_MARKER = "# AGY glibc plugin CLI wrapper";
    private static final int EM_AARCH64 = 183;
    private static final int PT_INTERP = 3;
    private static final int ELF64_EHDR_SIZE = 64;
    private static final int ELF64_PHDR_SIZE = 56;
    private static final int MAX_PHNUM = 128;
    private static final int MAX_INTERP_LEN = 256;

    private PluginCliWrapper() {
    }

    /** Returns true if this filename is an internal backup, temp file, or dotfile. */
    public static boolean shouldIgnoreFileName(String name) {
        if (name == null || name.isEmpty()) {
            return true;
        }
        return name.startsWith(".")
                || name.endsWith(REAL_SUFFIX)
                || name.endsWith(".tmp");
    }

    /**
     * Scans {@code plugin_bin/<plugin>/*} and {@code plugin_data/<plugin>/bin/*}
     * under {@code appDataDir} and wraps any glibc {@code aarch64} ELF binaries.
     *
     * @return number of binaries newly wrapped during this scan.
     */
    public static int scanAppDataPlugins(RuntimeManager runtime) {
        if (runtime == null) {
            return 0;
        }
        File appData = runtime.getAppDataDir();
        if (appData == null || !appData.isDirectory()) {
            return 0;
        }
        File loader = new File(runtime.getBinDir(), RuntimePaths.LOADER_NAME);
        File libDir = runtime.getLibDir();
        if (!loader.isFile() || !libDir.isDirectory()) {
            return 0;
        }
        boolean preloadLse = new File(libDir, "liblse_compat.so").isFile()
                && RuntimeManager.shouldPreloadLseCompat();

        int wrapped = 0;
        wrapped += scanPluginBinRoot(new File(appData, "plugin_bin"), loader, libDir, preloadLse);
        wrapped += scanPluginDataRoot(new File(appData, "plugin_data"), loader, libDir, preloadLse);
        return wrapped;
    }

    public static int scanDirectory(File dir, File loader, File libDir, boolean preloadLseCompat) {
        if (dir == null || !dir.isDirectory()) {
            return 0;
        }
        File[] files = dir.listFiles();
        if (files == null) {
            return 0;
        }
        int wrapped = 0;
        for (File file : files) {
            if (file.isFile() && wrapIfNeeded(file, loader, libDir, preloadLseCompat)) {
                wrapped++;
            }
        }
        return wrapped;
    }

    /**
     * Inspects {@code binary} and wraps it in place if it is a glibc
     * {@code aarch64} ELF dynamic executable requesting {@code /lib/ld-linux-aarch64*}.
     */
    public static boolean wrapIfNeeded(File binary,
                                       File loader,
                                       File libDir,
                                       boolean preloadLseCompat) {
        if (binary == null || !binary.isFile()
                || loader == null || !loader.isFile()
                || libDir == null || !libDir.isDirectory()) {
            return false;
        }
        String name = binary.getName();
        if (shouldIgnoreFileName(name) || isSymlink(binary)) {
            return false;
        }
        if (!needsGlibcWrapper(binary)) {
            return false;
        }

        File parent = binary.getParentFile();
        if (parent == null) {
            return false;
        }
        File real = new File(parent, name + REAL_SUFFIX);
        File tmp = new File(parent, "." + name + ".wrap." + System.nanoTime() + ".tmp");
        String wrapperScript = buildWrapperScript(loader, libDir, real, preloadLseCompat);

        try {
            if (real.exists() && !real.delete()) {
                Log.w(TAG, "cannot remove stale backup " + real);
                return false;
            }
            if (!binary.renameTo(real)) {
                Log.w(TAG, "cannot rename " + binary + " -> " + real);
                return false;
            }
            real.setReadable(true, false);
            real.setExecutable(true, false);

            writeFile(tmp, wrapperScript.getBytes(StandardCharsets.UTF_8));
            tmp.setReadable(true, false);
            tmp.setExecutable(true, false);

            if (!tmp.renameTo(binary)) {
                Log.w(TAG, "cannot move wrapper " + tmp + " -> " + binary + "; restoring original");
                tmp.delete();
                real.renameTo(binary);
                return false;
            }
            Log.i(TAG, "wrapped glibc plugin CLI: " + binary.getAbsolutePath());
            return true;
        } catch (IOException e) {
            Log.w(TAG, "failed wrapping " + binary + ": " + e.getMessage());
            tmp.delete();
            if (!binary.exists() && real.exists()) {
                real.renameTo(binary);
            }
            return false;
        }
    }

    /** Returns true if {@code file} is a 64-bit LE aarch64 ELF using glibc ld-linux. */
    static boolean needsGlibcWrapper(File file) {
        if (file == null || !file.isFile() || file.length() < ELF64_EHDR_SIZE) {
            return false;
        }
        try (RandomAccessFile raf = new RandomAccessFile(file, "r")) {
            byte[] ehdr = new byte[ELF64_EHDR_SIZE];
            raf.readFully(ehdr);

            // ELF magic: 0x7F 'E' 'L' 'F', ELFCLASS64 (2), ELFDATA2LSB (1).
            if (ehdr[0] != 0x7f || ehdr[1] != 'E' || ehdr[2] != 'L' || ehdr[3] != 'F'
                    || ehdr[4] != 2 || ehdr[5] != 1) {
                return false;
            }
            int machine = readU16LE(ehdr, 18);
            if (machine != EM_AARCH64) {
                return false;
            }
            long phoff = readU64LE(ehdr, 32);
            int phentsize = readU16LE(ehdr, 54);
            int phnum = readU16LE(ehdr, 56);
            if (phoff < ELF64_EHDR_SIZE || phentsize < ELF64_PHDR_SIZE
                    || phnum <= 0 || phnum > MAX_PHNUM) {
                return false;
            }
            long fileLen = raf.length();
            byte[] phdr = new byte[ELF64_PHDR_SIZE];
            for (int i = 0; i < phnum; i++) {
                long offset = phoff + (long) i * phentsize;
                if (offset + ELF64_PHDR_SIZE > fileLen) {
                    break;
                }
                raf.seek(offset);
                raf.readFully(phdr);
                int pType = readU32LE(phdr, 0);
                if (pType != PT_INTERP) {
                    continue;
                }
                long pOffset = readU64LE(phdr, 8);
                long pFilesz = readU64LE(phdr, 32);
                if (pOffset < 0 || pFilesz <= 0 || pFilesz > MAX_INTERP_LEN
                        || pOffset + pFilesz > fileLen) {
                    return false;
                }
                byte[] interpBytes = new byte[(int) pFilesz];
                raf.seek(pOffset);
                raf.readFully(interpBytes);
                int end = interpBytes.length;
                while (end > 0 && interpBytes[end - 1] == 0) {
                    end--;
                }
                String interp = new String(interpBytes, 0, end, StandardCharsets.US_ASCII);
                return interp.startsWith("/lib/ld-linux-aarch64");
            }
            return false;
        } catch (IOException e) {
            return false;
        }
    }

    static String buildWrapperScript(File loader,
                                     File libDir,
                                     File realBinary,
                                     boolean preloadLseCompat) {
        StringBuilder sb = new StringBuilder();
        sb.append("#!/system/bin/sh\n");
        sb.append(WRAPPER_MARKER).append(" (auto-generated for Android Bionic)\n");
        sb.append("unset LD_PRELOAD\n");
        sb.append("unset LD_LIBRARY_PATH\n");
        sb.append("exec ").append(ShellQuote.quote(loader.getAbsolutePath()));
        sb.append(" --library-path ").append(ShellQuote.quote(libDir.getAbsolutePath()));
        if (preloadLseCompat) {
            File lseCompat = new File(libDir, "liblse_compat.so");
            sb.append(" --preload ").append(ShellQuote.quote(lseCompat.getAbsolutePath()));
        }
        sb.append(' ').append(ShellQuote.quote(realBinary.getAbsolutePath()));
        sb.append(" \"$@\"\n");
        return sb.toString();
    }

    private static int scanPluginBinRoot(File pluginBinRoot,
                                         File loader,
                                         File libDir,
                                         boolean preloadLse) {
        if (!pluginBinRoot.isDirectory()) {
            return 0;
        }
        File[] plugins = pluginBinRoot.listFiles();
        if (plugins == null) {
            return 0;
        }
        int wrapped = 0;
        for (File pluginDir : plugins) {
            if (pluginDir.isDirectory()) {
                wrapped += scanDirectory(pluginDir, loader, libDir, preloadLse);
            }
        }
        return wrapped;
    }

    private static int scanPluginDataRoot(File pluginDataRoot,
                                          File loader,
                                          File libDir,
                                          boolean preloadLse) {
        if (!pluginDataRoot.isDirectory()) {
            return 0;
        }
        File[] plugins = pluginDataRoot.listFiles();
        if (plugins == null) {
            return 0;
        }
        int wrapped = 0;
        for (File pluginDir : plugins) {
            if (!pluginDir.isDirectory()) {
                continue;
            }
            File binDir = new File(pluginDir, "bin");
            if (binDir.isDirectory()) {
                wrapped += scanDirectory(binDir, loader, libDir, preloadLse);
            }
        }
        return wrapped;
    }

    private static boolean isSymlink(File file) {
        try {
            File parent = file.getParentFile();
            if (parent == null) {
                return false;
            }
            File canonParent = parent.getCanonicalFile();
            File expected = new File(canonParent, file.getName());
            return !expected.getCanonicalPath().equals(expected.getPath());
        } catch (IOException e) {
            return true;
        }
    }

    private static void writeFile(File target, byte[] data) throws IOException {
        try (FileOutputStream out = new FileOutputStream(target)) {
            out.write(data);
            out.flush();
        }
    }

    private static int readU16LE(byte[] buf, int off) {
        return (buf[off] & 0xff) | ((buf[off + 1] & 0xff) << 8);
    }

    private static int readU32LE(byte[] buf, int off) {
        return (buf[off] & 0xff)
                | ((buf[off + 1] & 0xff) << 8)
                | ((buf[off + 2] & 0xff) << 16)
                | ((buf[off + 3] & 0xff) << 24);
    }

    private static long readU64LE(byte[] buf, int off) {
        return ((long) buf[off] & 0xffL)
                | (((long) buf[off + 1] & 0xffL) << 8)
                | (((long) buf[off + 2] & 0xffL) << 16)
                | (((long) buf[off + 3] & 0xffL) << 24)
                | (((long) buf[off + 4] & 0xffL) << 32)
                | (((long) buf[off + 5] & 0xffL) << 40)
                | (((long) buf[off + 6] & 0xffL) << 48)
                | (((long) buf[off + 7] & 0xffL) << 56);
    }
}
