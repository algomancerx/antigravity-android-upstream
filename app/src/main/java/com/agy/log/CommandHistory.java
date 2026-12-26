package com.agy.log;

import org.json.JSONArray;
import java.util.ArrayList;
import java.util.List;

/**
 * Thread-safe history of recent command execution responses.
 */
public final class CommandHistory {

    public static final int DEFAULT_CAPACITY = 100;
    private final int capacity;
    private final CommandRecord[] history;
    private int head = 0;
    private int size = 0;

    public CommandHistory() {
        this(DEFAULT_CAPACITY);
    }

    public CommandHistory(int capacity) {
        this.capacity = Math.max(10, capacity);
        this.history = new CommandRecord[this.capacity];
    }

    public synchronized void record(CommandRecord record) {
        if (record == null) return;
        if (size < capacity) {
            int writeIndex = head + size;
            if (writeIndex >= capacity) {
                writeIndex -= capacity;
            }
            history[writeIndex] = record;
            size++;
        } else {
            history[head] = record;
            head++;
            if (head == capacity) {
                head = 0;
            }
        }
    }

    public synchronized List<CommandRecord> getRecent(int maxCount) {
        int count = Math.min(Math.max(1, maxCount), size);
        List<CommandRecord> list = new ArrayList<>(count);
        int idx = head + (size - count);
        if (idx >= capacity) {
            idx -= capacity;
        }
        for (int i = 0; i < count; i++) {
            list.add(history[idx]);
            idx++;
            if (idx == capacity) {
                idx = 0;
            }
        }
        return list;
    }

    public synchronized CommandRecord getById(String id) {
        if (id == null) return null;
        int idx = head;
        for (int i = 0; i < size; i++) {
            CommandRecord r = history[idx];
            if (id.equals(r.id)) {
                return r;
            }
            idx++;
            if (idx == capacity) {
                idx = 0;
            }
        }
        return null;
    }

    public static JSONArray toJsonArray(List<CommandRecord> records) {
        JSONArray arr = new JSONArray();
        if (records != null) {
            for (CommandRecord r : records) {
                arr.put(r.toJson());
            }
        }
        return arr;
    }
}
