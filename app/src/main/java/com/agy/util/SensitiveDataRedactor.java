package com.agy.util;

import android.net.Uri;

import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Redacts credentials and query strings before URLs enter logs or exported reports. */
public final class SensitiveDataRedactor {

    private static final Pattern URL = Pattern.compile("(?i)(?:https?|wss?)://[^\\s\\\"'<>]+");
    private static final Pattern SECRET_FIELD = Pattern.compile(
            "(?i)([\\\"]?(?:access[_-]?token|refresh[_-]?token|id[_-]?token|"
                    + "csrf[_-]?token|auth[_-]?token|oauth[_-]?token|client[_-]?secret|"
                    + "device[_-]?code|code[_-]?verifier|session[_-]?state|password|passwd|"
                    + "api[_-]?key|secret)[\\\"]?"
                    + "\\s*[:=]\\s*[\\\"]?)([^\\\"'\\s,;&}]+)");
    private static final Pattern SENSITIVE_HEADER = Pattern.compile(
            "(?i)([\\\"]?(?:authorization|cookie)[\\\"]?\\s*[:=]\\s*)[^,}\\r\\n]+");
    private static final Pattern BEARER = Pattern.compile(
            "(?i)(\\bBearer\\s+)[A-Za-z0-9._~+/-]+=*");

    private static final int FLAG_URL = 1;
    private static final int FLAG_SECRET = 2;
    private static final int FLAG_HEADER = 4;
    private static final int FLAG_BEARER = 8;

    private SensitiveDataRedactor() {
    }

    /** Returns only the scheme, host, and port; path, credentials, query and fragment are omitted. */
    public static String safeUrl(String value) {
        if (value == null || value.isEmpty()) {
            return "<url>";
        }
        try {
            Uri uri = Uri.parse(value);
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.isEmpty()) {
                return "<url>";
            }
            StringBuilder safe = new StringBuilder()
                    .append(scheme.toLowerCase(Locale.US)).append("://").append(host);
            int port = uri.getPort();
            if (port >= 0) {
                safe.append(':').append(port);
            }
            return safe.append("/<redacted>").toString();
        } catch (Exception ignored) {
            return "<url>";
        }
    }

    /** Redacts full URL paths and sensitive token fields embedded in arbitrary log text. */
    public static String redactLine(String line) {
        if (line == null || line.isEmpty()) {
            return line;
        }
        int flags = scanMarkers(line);
        if (flags == 0) {
            return line;
        }
        String redacted = line;
        if ((flags & FLAG_URL) != 0) {
            Matcher urls = URL.matcher(redacted);
            if (urls.find()) {
                StringBuffer output = new StringBuffer(redacted.length());
                do {
                    urls.appendReplacement(output, Matcher.quoteReplacement(safeUrl(urls.group())));
                } while (urls.find());
                urls.appendTail(output);
                redacted = output.toString();
            }
        }
        if ((flags & FLAG_SECRET) != 0) {
            Matcher m = SECRET_FIELD.matcher(redacted);
            if (m.find()) {
                redacted = m.replaceAll("$1<redacted>");
            }
        }
        if ((flags & FLAG_HEADER) != 0) {
            Matcher m = SENSITIVE_HEADER.matcher(redacted);
            if (m.find()) {
                redacted = m.replaceAll("$1<redacted>");
            }
        }
        if ((flags & FLAG_BEARER) != 0) {
            Matcher m = BEARER.matcher(redacted);
            if (m.find()) {
                redacted = m.replaceAll("$1<redacted>");
            }
        }
        return redacted;
    }

    /**
     * Single-pass, zero-allocation marker scan. Returns a bitmask of which regexes could possibly
     * match {@code s} (0 means none can match and all regexes may be safely skipped).
     */
    private static int scanMarkers(String s) {
        int len = s.length();
        int flags = 0;
        boolean hasAssign = false;
        boolean maybeSecret = false;
        boolean maybeHeader = false;
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            if (c >= 'A' && c <= 'Z') {
                c = (char) (c + 32);
            }
            switch (c) {
                case ':':
                    hasAssign = true;
                    if ((flags & FLAG_URL) == 0 && i + 2 < len
                            && s.charAt(i + 1) == '/' && s.charAt(i + 2) == '/') {
                        flags |= FLAG_URL;
                    }
                    break;
                case '=':
                    hasAssign = true;
                    break;
                case 't':
                    if (!maybeSecret && startsWithAsciiIgnoreCase(s, i, "token")) {
                        maybeSecret = true;
                    }
                    break;
                case 's':
                    if (!maybeSecret && (startsWithAsciiIgnoreCase(s, i, "secret")
                            || startsWithAsciiIgnoreCase(s, i, "state"))) {
                        maybeSecret = true;
                    }
                    break;
                case 'c':
                    if (!maybeSecret && startsWithAsciiIgnoreCase(s, i, "code")) {
                        maybeSecret = true;
                    }
                    if (!maybeHeader && startsWithAsciiIgnoreCase(s, i, "cookie")) {
                        maybeHeader = true;
                    }
                    break;
                case 'p':
                    if (!maybeSecret && startsWithAsciiIgnoreCase(s, i, "pass")) {
                        maybeSecret = true;
                    }
                    break;
                case 'k':
                    if (!maybeSecret && startsWithAsciiIgnoreCase(s, i, "key")) {
                        maybeSecret = true;
                    }
                    break;
                case 'a':
                    if (!maybeHeader && startsWithAsciiIgnoreCase(s, i, "authorization")) {
                        maybeHeader = true;
                    }
                    break;
                case 'b':
                    if ((flags & FLAG_BEARER) == 0 && startsWithAsciiIgnoreCase(s, i, "bearer")) {
                        flags |= FLAG_BEARER;
                    }
                    break;
                default:
                    break;
            }
        }
        if (hasAssign) {
            if (maybeSecret) {
                flags |= FLAG_SECRET;
            }
            if (maybeHeader) {
                flags |= FLAG_HEADER;
            }
        }
        return flags;
    }

    private static boolean startsWithAsciiIgnoreCase(String s, int offset, String lowerNeedle) {
        int nLen = lowerNeedle.length();
        if (offset + nLen > s.length()) {
            return false;
        }
        for (int j = 1; j < nLen; j++) {
            char c = s.charAt(offset + j);
            if (c >= 'A' && c <= 'Z') {
                c = (char) (c + 32);
            }
            if (c != lowerNeedle.charAt(j)) {
                return false;
            }
        }
        return true;
    }
}
