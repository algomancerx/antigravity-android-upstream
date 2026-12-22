package com.agy.runtime;

import android.content.Context;

import com.agy.core.CoreEnvironment;
import com.agy.core.CoreRuntimeState;

import java.io.File;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Unpacks the bundled native runtime (assets/runtime) and web UI (assets/web)
 * into getFilesDir(), verifies the runtime manifest hashes (fail-closed), and
 * describes how to launch the patched core through the glibc loader.
 *
 * targetSdk 28 is required so the loader/core can be exec'd from the data dir.
 */
public final class RuntimeManager {

    public static final String CORE_VERSION = RuntimeConfig.CORE_VERSION;

    private static final String[] REQUIRED_CPU_FEATURES = {
            "atomics",  // FEAT_LSE     (ARMv8.1-A)
            "asimdrdm", // FEAT_RDM     (ARMv8.1-A)
            "fcma",     // FEAT_FCMA    (ARMv8.3-A)
            "lrcpc",    // FEAT_LRCPC   (ARMv8.3-A)
            "asimddp",  // FEAT_DotProd (ARMv8.2-A/8.4-A)
            "ilrcpc"    // FEAT_LRCPC2  (ARMv8.4-A)
    };

    private final Context appContext;
    private final String csrfToken;
    private final RuntimePaths paths;
    private final NetworkMonitorHolder network;
    /** Guards against starting the background env install more than once. */
    private final AtomicBoolean envInstallStarted = new AtomicBoolean(false);

    public RuntimeManager(Context context) {
        this.appContext = context.getApplicationContext();
        this.csrfToken = UUID.randomUUID().toString();
        this.paths = new RuntimePaths(context);
        this.network = new NetworkMonitorHolder(context);
    }

    public Context appContext() {
        return appContext;
    }

    public int getHttpsPort() {
        return RuntimeConfig.httpsPort(appContext);
    }

    public String getCsrfToken() {
        return csrfToken;
    }

    public File getRuntimeDir() {
        return paths.getRuntimeDir();
    }

    public File getWebDir() {
        return paths.getWebDir();
    }

    public File getBinDir() {
        return paths.getBinDir();
    }

    public File getLibDir() {
        return paths.getLibDir();
    }

    public File getCertFile() {
        return paths.getCertFile();
    }

    public File getGeminiDir() {
        return paths.getGeminiDir();
    }

    public File getAppDataDir() {
        return paths.getAppDataDir();
    }

    public File getProjectsDir() {
        return paths.getProjectsDir();
    }

    /**
     * Phase 1: extract {@code assets/runtime} (the core + glibc) and the web UI,
     * verify the runtime manifest sha256 (fail-closed), and prepare DNS/onboarding.
     * Idempotent: a runtime whose marker is present and whose manifest still
     * verifies is reused.
     */
    public synchronized void installCore() {
        CoreInstaller.installCore(this);
    }

    /**
     * Phase 2: extract the bionic toolchain and regenerate {@code runtime/bin}
     * bridges on a daemon thread, in parallel with core startup. Best-effort.
     */
    public void installEnvInBackground() {
        EnvInstallScheduler.schedule(this, envInstallStarted);
    }

    /** Loader + flags + env required to boot the patched core. */
    public String[] coreCommand() {
        File bin = getBinDir();
        File lib = getLibDir();
        File loader = new File(bin, RuntimePaths.LOADER_NAME);
        File core = new File(bin, RuntimePaths.CORE_NAME);
        File lseCompat = new File(lib, "liblse_compat.so");
        if (!loader.isFile()) {
            throw new IllegalStateException("glibc loader missing: " + loader);
        }
        if (!core.isFile()) {
            throw new IllegalStateException("core binary missing: " + core);
        }

        java.util.List<String> cmd = new java.util.ArrayList<>();
        cmd.add(loader.getAbsolutePath());
        cmd.add("--library-path");
        cmd.add(lib.getAbsolutePath());
        if (lseCompat.isFile() && shouldPreloadLseCompat()) {
            cmd.add("--preload");
            cmd.add(lseCompat.getAbsolutePath());
        } else if (lseCompat.isFile()) {
            android.util.Log.i("RuntimeManager",
                    "CPU supports all emulated ARMv8.1+ features; skipping liblse_compat.so preload");
        }
        cmd.add(core.getAbsolutePath());
        cmd.add("--standalone");
        cmd.add("--override_ide_name");
        cmd.add("antigravity");
        cmd.add("--subclient_type");
        cmd.add("hub");
        cmd.add("--override_ide_version");
        cmd.add(CORE_VERSION);
        cmd.add("--override_user_agent_name");
        cmd.add("antigravity");
        cmd.add("--https_server_port");
        cmd.add(String.valueOf(getHttpsPort()));
        cmd.add("--csrf_token");
        cmd.add(csrfToken);
        // Stable across builds: HOME/.gemini/<APP_DATA_DIR_NAME>.
        cmd.add("--app_data_dir");
        cmd.add(RuntimePaths.APP_DATA_DIR_NAME);
        cmd.add("--web_bundle_path");
        cmd.add(getWebDir().getAbsolutePath());
        cmd.add("--enable_sidecars");

        return cmd.toArray(new String[0]);
    }

    public void applyEnvironment(ProcessBuilder pb) {
        CoreEnvironment.apply(this, pb);
    }

    /**
     * Returns true if {@code cpuInfo} reports at least one {@code Features} line
     * and every reported core lists all instruction-set features emulated by
     * {@code liblse_compat.so}.
     */
    static boolean hasAllEmulatedCpuFeatures(String cpuInfo) {
        if (cpuInfo == null || cpuInfo.isEmpty()) {
            return false;
        }
        boolean sawFeaturesLine = false;
        String[] lines = cpuInfo.split("\\r?\\n");
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            int colon = line.indexOf(':');
            if (colon <= 0) {
                continue;
            }
            if (!"Features".equals(line.substring(0, colon).trim())) {
                continue;
            }
            sawFeaturesLine = true;
            String featuresText = line.substring(colon + 1).trim();
            if (featuresText.isEmpty()) {
                return false;
            }
            java.util.Set<String> present = new java.util.HashSet<>();
            String[] tokens = featuresText.split("\\s+");
            for (int j = 0; j < tokens.length; j++) {
                if (!tokens[j].isEmpty()) {
                    present.add(tokens[j]);
                }
            }
            for (int j = 0; j < REQUIRED_CPU_FEATURES.length; j++) {
                if (!present.contains(REQUIRED_CPU_FEATURES[j])) {
                    return false;
                }
            }
        }
        return sawFeaturesLine;
    }

    /** Fails closed (returns true) if CPU capabilities cannot be verified. */
    public static boolean shouldPreloadLseCompat() {
        try {
            File cpuInfoFile = new File("/proc/cpuinfo");
            if (!cpuInfoFile.isFile() || !cpuInfoFile.canRead()) {
                return true;
            }
            StringBuilder sb = new StringBuilder(1024);
            try (java.io.BufferedReader br = new java.io.BufferedReader(
                    new java.io.FileReader(cpuInfoFile))) {
                String line;
                while ((line = br.readLine()) != null) {
                    if (line.startsWith("Features")) {
                        sb.append(line).append('\n');
                    }
                }
            }
            return !hasAllEmulatedCpuFeatures(sb.toString());
        } catch (Exception e) {
            return true;
        }
    }

    // ---- network config ---------------------------------------------------

    /** Start watching the default network; on changes the DNS config is rewritten. */
    public void startNetworkMonitor() {
        network.start();
    }

    /** Unregisters the process network callback when the core service stops. */
    public void stopNetworkMonitor() {
        network.unregister();
    }

    /**
     * Refresh DNS config in place. Rewriting resolv.conf is enough for a running
     * core: it uses GODEBUG=netdns=go and re-reads the file, so the process is
     * not restarted.
     */
    public synchronized void refreshNetwork() {
        writeNetworkConfig();
        if (CoreRuntimeState.serverUrl != null) {
            android.util.Log.d("RuntimeManager", "network changed; rewrote DNS config (core stays up)");
        } else {
            android.util.Log.d("RuntimeManager", "network changed; DNS config refreshed");
        }
    }

    public synchronized void writeNetworkConfig() {
        NetworkConfigWriter.write(appContext);
    }
}