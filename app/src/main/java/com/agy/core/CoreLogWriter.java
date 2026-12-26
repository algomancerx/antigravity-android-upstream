package com.agy.core;

import android.util.Log;

import com.agy.util.SensitiveDataRedactor;

import java.io.BufferedWriter;
import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;

/** Appends core stdout to files/logs/core.log. */
public final class CoreLogWriter {

    private static final String TAG = "CoreLogWriter";
    private static final int BUFFER_SIZE_CHARS = 8192;

    private CoreLogWriter() {
    }

    public static Writer open(File filesDir) {
        try {
            File dir = new File(filesDir, "logs");
            dir.mkdirs();
            return new BufferedWriter(
                    new OutputStreamWriter(new FileOutputStream(new File(dir, "core.log"), false),
                            StandardCharsets.UTF_8),
                    BUFFER_SIZE_CHARS);
        } catch (Exception e) {
            Log.w(TAG, "cannot open core log", e);
            return null;
        }
    }

    public static void writeLine(Writer log, String line) {
        if (log == null || line == null) {
            return;
        }
        writeRedactedLine(log, SensitiveDataRedactor.redactLine(line));
    }

    /** Writes a line that has already been passed through {@link SensitiveDataRedactor#redactLine(String)}. */
    public static void writeRedactedLine(Writer log, String safeLine) {
        if (log == null || safeLine == null) {
            return;
        }
        try {
            log.write(safeLine);
            log.write('\n');
            log.flush();
        } catch (Exception ignored) {
        }
    }

    public static void closeQuietly(Writer writer) {
        if (writer != null) {
            try {
                writer.close();
            } catch (Exception ignored) {
            }
        }
    }
}
