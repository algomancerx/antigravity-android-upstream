package com.agy.log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

/**
 * High-performance thread-safe circular ring buffer for execution logs and telemetry.
 */
public final class LogRingBuffer {

    public static final int DEFAULT_CAPACITY = 500;

    public static final class LogEntry {
        public final long timestamp;
        public final String channel;
        public final String level;
        public final String text;

        public LogEntry(long timestamp, String channel, String level, String text) {
            this.timestamp = timestamp;
            this.channel = channel != null ? channel : "core";
            this.level = level != null ? level : "INFO";
            this.text = text != null ? text : "";
        }

        public JSONObject toJson() {
            JSONObject obj = new JSONObject();
            try {
                obj.put("time", timestamp);
                obj.put("channel", channel);
                obj.put("level", level);
                obj.put("msg", text);
            } catch (JSONException ignored) {
            }
            return obj;
        }
    }

    private final int capacity;
    private final LogEntry[] buffer;
    private int head = 0;
    private int size = 0;

    public LogRingBuffer() {
        this(DEFAULT_CAPACITY);
    }

    public LogRingBuffer(int capacity) {
        this.capacity = Math.max(50, capacity);
        this.buffer = new LogEntry[this.capacity];
    }

    public synchronized void append(String channel, String level, String text) {
        LogEntry entry = new LogEntry(System.currentTimeMillis(), channel, level, text);
        if (size < capacity) {
            int writeIndex = head + size;
            if (writeIndex >= capacity) {
                writeIndex -= capacity;
            }
            buffer[writeIndex] = entry;
            size++;
        } else {
            buffer[head] = entry;
            head++;
            if (head == capacity) {
                head = 0;
            }
        }
    }

    public synchronized void appendLine(String line) {
        if (line == null || line.trim().isEmpty()) {
            return;
        }
        String channel = "core";
        String level = "INFO";
        if (line.contains("[ERROR]") || line.contains("ERROR:") || line.startsWith("E ")) {
            level = "ERROR";
        } else if (line.contains("[WARN]") || line.contains("WARNING:") || line.startsWith("W ")) {
            level = "WARN";
        } else if (line.contains("[DEBUG]") || line.startsWith("D ")) {
            level = "DEBUG";
        }
        append(channel, level, line);
    }

    public synchronized List<LogEntry> getRecent(int maxCount) {
        int count = Math.min(Math.max(1, maxCount), size);
        List<LogEntry> result = new ArrayList<>(count);
        int idx = head + (size - count);
        if (idx >= capacity) {
            idx -= capacity;
        }
        for (int i = 0; i < count; i++) {
            result.add(buffer[idx]);
            idx++;
            if (idx == capacity) {
                idx = 0;
            }
        }
        return result;
    }

    public synchronized List<LogEntry> getSince(long sinceTimestamp) {
        List<LogEntry> result = new ArrayList<>();
        int idx = head;
        for (int i = 0; i < size; i++) {
            LogEntry entry = buffer[idx];
            if (entry.timestamp > sinceTimestamp) {
                result.add(entry);
            }
            idx++;
            if (idx == capacity) {
                idx = 0;
            }
        }
        return result;
    }

    public static JSONArray toJsonArray(List<LogEntry> entries) {
        JSONArray arr = new JSONArray();
        if (entries != null) {
            for (LogEntry entry : entries) {
                arr.put(entry.toJson());
            }
        }
        return arr;
    }
}
