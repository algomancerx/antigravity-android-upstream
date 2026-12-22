package com.agy.runtime;

import android.os.FileObserver;
import android.util.Log;

import java.io.File;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Watches {@code plugin_bin/} and {@code plugin_data/} under {@code appDataDir}
 * while the core server is running so any glibc {@code linux_arm64} plugin CLI
 * binary (such as {@code gsheets}, {@code gdocs}, or {@code gcalendar}) is
 * automatically wrapped to run via Antigravity's bundled glibc loader.
 */
public final class PluginCliWatcher {

    private static final String TAG = "PluginCliWatcher";
    private static final int EVENT_MASK =
            FileObserver.CLOSE_WRITE | FileObserver.MOVED_TO | FileObserver.CREATE;

    private final RuntimeManager runtime;
    private final File loader;
    private final File libDir;
    private final boolean preloadLse;
    private final Map<String, FileObserver> observers = new HashMap<>();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean writing = new AtomicBoolean(false);
    private ExecutorService executor;

    public PluginCliWatcher(RuntimeManager runtime) {
        this.runtime = runtime;
        this.loader = new File(runtime.getBinDir(), RuntimePaths.LOADER_NAME);
        this.libDir = runtime.getLibDir();
        this.preloadLse = new File(libDir, "liblse_compat.so").isFile()
                && RuntimeManager.shouldPreloadLseCompat();
    }

    public synchronized void start() {
        if (!running.compareAndSet(false, true)) {
            return;
        }
        executor = Executors.newSingleThreadExecutor(r -> {
            Thread t = new Thread(r, "PluginCliWatcher");
            t.setDaemon(true);
            return t;
        });

        File appData = runtime.getAppDataDir();
        if (appData == null) {
            return;
        }
        File pluginBinRoot = new File(appData, "plugin_bin");
        File pluginDataRoot = new File(appData, "plugin_data");
        File pluginShimsRoot = new File(appData, "plugin_cli_shims");

        watchPluginBinRoot(pluginBinRoot);
        watchPluginDataRoot(pluginDataRoot);
        watchPluginShimsRoot(pluginShimsRoot);

        schedule(() -> {
            writing.set(true);
            try {
                int wrapped = PluginCliWrapper.scanAppDataPlugins(runtime);
                if (wrapped > 0) {
                    Log.i(TAG, "initial scan wrapped " + wrapped + " glibc plugin CLI(s)");
                }
            } finally {
                writing.set(false);
            }
        });
        Log.i(TAG, "watching " + observers.size() + " plugin dir(s)");
    }

    public synchronized void stop() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        for (FileObserver observer : observers.values()) {
            try {
                observer.stopWatching();
            } catch (Throwable ignored) {
            }
        }
        observers.clear();
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
    }

    private void watchPluginBinRoot(final File root) {
        if (!ensureDir(root)) {
            return;
        }
        addObserver(root, (event, path) -> {
            if (path == null) {
                return;
            }
            File child = new File(root, path);
            if (child.isDirectory()) {
                schedule(() -> {
                    watchLeafBinDir(child);
                    wrapDirectorySafe(child);
                });
            }
        });
        File[] children = root.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    watchLeafBinDir(child);
                }
            }
        }
    }

    private void watchPluginDataRoot(final File root) {
        if (!ensureDir(root)) {
            return;
        }
        addObserver(root, (event, path) -> {
            if (path == null) {
                return;
            }
            File pluginDir = new File(root, path);
            if (pluginDir.isDirectory()) {
                schedule(() -> watchPluginDataDir(pluginDir));
            }
        });
        File[] children = root.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    watchPluginDataDir(child);
                }
            }
        }
    }

    private void watchPluginDataDir(final File pluginDir) {
        if (!pluginDir.isDirectory()) {
            return;
        }
        addObserver(pluginDir, (event, path) -> {
            if (!"bin".equals(path)) {
                return;
            }
            File binDir = new File(pluginDir, "bin");
            if (binDir.isDirectory()) {
                schedule(() -> {
                    watchLeafBinDir(binDir);
                    wrapDirectorySafe(binDir);
                });
            }
        });
        File binDir = new File(pluginDir, "bin");
        if (binDir.isDirectory()) {
            watchLeafBinDir(binDir);
        }
    }

    private void watchPluginShimsRoot(final File root) {
        if (!ensureDir(root)) {
            return;
        }
        addObserver(root, (event, path) -> {
            if (path == null) {
                return;
            }
            File sessionDir = new File(root, path);
            if (sessionDir.isDirectory()) {
                schedule(() -> {
                    watchPluginShimSessionDir(sessionDir);
                    rewriteShimDirectorySafe(sessionDir);
                });
            }
        });
        File[] children = root.listFiles();
        if (children != null) {
            for (File child : children) {
                if (child.isDirectory()) {
                    watchPluginShimSessionDir(child);
                }
            }
        }
    }

    private void watchPluginShimSessionDir(final File sessionDir) {
        if (!sessionDir.isDirectory()) {
            return;
        }
        addObserver(sessionDir, (event, path) -> {
            if (writing.get() || PluginCliWrapper.shouldIgnoreFileName(path)) {
                return;
            }
            final File candidate = new File(sessionDir, path);
            schedule(() -> rewriteShimFileSafe(candidate));
        });
    }

    private void watchLeafBinDir(final File binDir) {
        if (!binDir.isDirectory()) {
            return;
        }
        addObserver(binDir, (event, path) -> {
            if (writing.get() || PluginCliWrapper.shouldIgnoreFileName(path)) {
                return;
            }
            final File candidate = new File(binDir, path);
            schedule(() -> wrapFileSafe(candidate));
        });
    }

    private synchronized void addObserver(File dir, final EventCallback callback) {
        if (!running.get()) {
            return;
        }
        String key = dir.getAbsolutePath();
        if (observers.containsKey(key)) {
            return;
        }
        FileObserver observer = new FileObserver(key, EVENT_MASK) {
            @Override
            public void onEvent(int event, String path) {
                if (!running.get()) {
                    return;
                }
                callback.onEvent(event, path);
            }
        };
        observer.startWatching();
        observers.put(key, observer);
    }

    private void wrapDirectorySafe(File dir) {
        if (!running.get()) {
            return;
        }
        writing.set(true);
        try {
            PluginCliWrapper.scanDirectory(dir, loader, libDir, preloadLse);
        } finally {
            writing.set(false);
        }
    }

    private void wrapFileSafe(File file) {
        if (!running.get() || !file.isFile()) {
            return;
        }
        writing.set(true);
        try {
            PluginCliWrapper.wrapIfNeeded(file, loader, libDir, preloadLse);
        } finally {
            writing.set(false);
        }
    }

    private void rewriteShimDirectorySafe(File dir) {
        if (!running.get() || !dir.isDirectory()) {
            return;
        }
        File[] files = dir.listFiles();
        if (files == null) {
            return;
        }
        writing.set(true);
        try {
            for (File file : files) {
                if (file.isFile()) {
                    PluginCliWrapper.rewritePluginShimIfNeeded(file, runtime);
                }
            }
        } finally {
            writing.set(false);
        }
    }

    private void rewriteShimFileSafe(File file) {
        if (!running.get() || !file.isFile()) {
            return;
        }
        writing.set(true);
        try {
            PluginCliWrapper.rewritePluginShimIfNeeded(file, runtime);
        } finally {
            writing.set(false);
        }
    }

    private void schedule(Runnable task) {
        ExecutorService exec = this.executor;
        if (exec == null || exec.isShutdown() || !running.get()) {
            return;
        }
        try {
            exec.execute(task);
        } catch (Throwable ignored) {
        }
    }

    private static boolean ensureDir(File dir) {
        return dir.isDirectory() || dir.mkdirs() || dir.isDirectory();
    }

    private interface EventCallback {
        void onEvent(int event, String path);
    }
}
