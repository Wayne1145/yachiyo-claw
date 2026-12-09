package io.github.yachiyoclaw.agent;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure-JVM security policy for {@code YachiyoDeviceAccessPlugin#execShizuku}.
 *
 * <p>Allows only narrowly scoped, injection-free device-automation commands without a native
 * approval nonce (executing {@code /system/bin/input} directly via argv without a shell, or
 * running the exact hardcoded read-only UI observe pipeline). Every other command requires a
 * single-use {@link SkillScriptApprovalStore} approval nonce bound to
 * {@link #approvalBindingDigest(String)}.
 */
final class ShizukuCommandPolicy {
    static final int MAX_COMMAND_LENGTH = 32_768;
    static final int MAX_INPUT_TEXT_LENGTH = 8_192;

    static final String CANONICAL_OBSERVE_COMMAND =
        "uiautomator dump /data/local/tmp/yachiyo-window.xml >/dev/null 2>&1; "
            + "head -c 16384 /data/local/tmp/yachiyo-window.xml; echo; "
            + "dumpsys window | grep -E \"mCurrentFocus|mFocusedApp\"";

    private static final Pattern EXECUTION_ID_PATTERN = Pattern.compile("^[A-Za-z0-9._-]{8,128}$");
    private static final Pattern INPUT_TAP_PATTERN = Pattern.compile("^input tap ([0-9]{1,5}) ([0-9]{1,5})$");
    private static final Pattern INPUT_SWIPE_PATTERN = Pattern.compile(
        "^input swipe ([0-9]{1,5}) ([0-9]{1,5}) ([0-9]{1,5}) ([0-9]{1,5})(?: ([0-9]{1,5}))?$"
    );
    private static final Pattern SAFE_KEYEVENT_PATTERN = Pattern.compile("^[A-Za-z0-9_]{1,40}$");
    private static final Pattern SAFE_UNQUOTED_TEXT_PATTERN = Pattern.compile("^[A-Za-z0-9_.%:@/+=-]{1,8192}$");

    private ShizukuCommandPolicy() {}

    static final class Resolution {
        final boolean allowlisted;
        final String[] argv;
        final String bindingDigest;

        Resolution(boolean allowlisted, String[] argv, String bindingDigest) {
            this.allowlisted = allowlisted;
            this.argv = Arrays.copyOf(argv, argv.length);
            this.bindingDigest = bindingDigest;
        }
    }

    static Resolution resolve(String rawCommand) {
        if (rawCommand == null || rawCommand.indexOf('\u0000') >= 0) {
            throw new IllegalArgumentException("invalid_command");
        }
        String trimmed = rawCommand.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_COMMAND_LENGTH) {
            throw new IllegalArgumentException("invalid_command");
        }
        String digest = approvalBindingDigest(trimmed);

        if (CANONICAL_OBSERVE_COMMAND.equals(trimmed)) {
            return new Resolution(
                true,
                new String[] { "/system/bin/sh", "-c", CANONICAL_OBSERVE_COMMAND },
                digest
            );
        }

        Matcher tapMatcher = INPUT_TAP_PATTERN.matcher(trimmed);
        if (tapMatcher.matches()) {
            return new Resolution(
                true,
                new String[] { "/system/bin/input", "tap", tapMatcher.group(1), tapMatcher.group(2) },
                digest
            );
        }

        Matcher swipeMatcher = INPUT_SWIPE_PATTERN.matcher(trimmed);
        if (swipeMatcher.matches()) {
            String duration = swipeMatcher.group(5);
            String[] argv = duration != null
                ? new String[] {
                    "/system/bin/input",
                    "swipe",
                    swipeMatcher.group(1),
                    swipeMatcher.group(2),
                    swipeMatcher.group(3),
                    swipeMatcher.group(4),
                    duration,
                }
                : new String[] {
                    "/system/bin/input",
                    "swipe",
                    swipeMatcher.group(1),
                    swipeMatcher.group(2),
                    swipeMatcher.group(3),
                    swipeMatcher.group(4),
                };
            return new Resolution(true, argv, digest);
        }

        if (trimmed.startsWith("input keyevent ")) {
            String keyToken = parseSingleArgumentToken(trimmed.substring("input keyevent ".length()), 64);
            if (keyToken != null && SAFE_KEYEVENT_PATTERN.matcher(keyToken).matches()) {
                return new Resolution(
                    true,
                    new String[] { "/system/bin/input", "keyevent", keyToken },
                    digest
                );
            }
        }

        if (trimmed.startsWith("input text ")) {
            String textToken = parseSingleArgumentToken(
                trimmed.substring("input text ".length()),
                MAX_INPUT_TEXT_LENGTH
            );
            if (textToken != null && !textToken.isEmpty()) {
                return new Resolution(
                    true,
                    new String[] { "/system/bin/input", "text", textToken },
                    digest
                );
            }
        }

        return new Resolution(
            false,
            new String[] { "/system/bin/sh", "-c", trimmed },
            digest
        );
    }

    /**
     * Parses a single POSIX single-quoted shell word (supporting standard {@code '\''} quote
     * escaping) or a strictly safe unquoted token. Rejects any trailing text, extra tokens,
     * newlines, NUL bytes, or shell metacharacters outside single quotes.
     */
    static String parseSingleArgumentToken(String rawToken, int maxLength) {
        if (rawToken == null || rawToken.isEmpty()) return null;
        if (rawToken.indexOf('\u0000') >= 0 || rawToken.indexOf('\n') >= 0 || rawToken.indexOf('\r') >= 0) {
            return null;
        }
        if (rawToken.charAt(0) != '\'') {
            if (rawToken.length() > maxLength) return null;
            return SAFE_UNQUOTED_TEXT_PATTERN.matcher(rawToken).matches() ? rawToken : null;
        }
        StringBuilder decoded = new StringBuilder(Math.min(rawToken.length(), maxLength));
        int index = 0;
        int length = rawToken.length();
        while (index < length) {
            if (rawToken.charAt(index) != '\'') {
                return null;
            }
            index++; // consume opening single quote
            int closeIndex = rawToken.indexOf('\'', index);
            if (closeIndex < 0) {
                return null;
            }
            decoded.append(rawToken, index, closeIndex);
            if (decoded.length() > maxLength) {
                return null;
            }
            index = closeIndex + 1; // consume closing single quote
            if (index == length) {
                return decoded.toString();
            }
            // Standard POSIX single-quote escape produced by shellQuote(): '\''
            if (index + 1 < length && rawToken.charAt(index) == '\\' && rawToken.charAt(index + 1) == '\'') {
                decoded.append('\'');
                if (decoded.length() > maxLength) {
                    return null;
                }
                index += 2;
                if (index == length) {
                    return decoded.toString();
                }
                continue;
            }
            return null;
        }
        return null;
    }

    static String approvalBindingDigest(String command) {
        String safe = command == null ? "" : command.trim();
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest(("shizuku:exec:" + safe).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(bytes.length * 2);
            for (byte value : bytes) {
                hex.append(String.format(Locale.ROOT, "%02x", value & 0xff));
            }
            return hex.toString();
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException("sha256_unavailable", impossible);
        }
    }

    static boolean isValidExecutionId(String executionId) {
        return executionId != null && EXECUTION_ID_PATTERN.matcher(executionId).matches();
    }

    static String resolveExecutionId(String requested) {
        if (requested == null || requested.trim().isEmpty()) {
            return "shizuku-" + UUID.randomUUID();
        }
        String trimmed = requested.trim();
        if (!isValidExecutionId(trimmed)) {
            throw new IllegalArgumentException("invalid_shizuku_execution_id");
        }
        return trimmed;
    }

    /**
     * Thread-safe bounded LRU set of cancelled Shizuku execution IDs to prevent unbounded memory
     * growth when cancel requests arrive for already-finished or unknown execution IDs.
     */
    static final class BoundedCancellationSet {
        private final int maxEntries;
        private final LinkedHashMap<String, Boolean> entries;

        BoundedCancellationSet(int maxEntries) {
            this.maxEntries = Math.max(1, maxEntries);
            this.entries = new LinkedHashMap<String, Boolean>(Math.min(64, this.maxEntries), 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Boolean> eldest) {
                    return size() > BoundedCancellationSet.this.maxEntries;
                }
            };
        }

        synchronized void add(String executionId) {
            if (executionId == null || executionId.isEmpty()) return;
            entries.put(executionId, Boolean.TRUE);
        }

        synchronized boolean contains(String executionId) {
            if (executionId == null || executionId.isEmpty()) return false;
            return entries.get(executionId) != null;
        }

        synchronized void remove(String executionId) {
            if (executionId == null || executionId.isEmpty()) return;
            entries.remove(executionId);
        }

        synchronized void clear() {
            entries.clear();
        }

        synchronized int size() {
            return entries.size();
        }
    }
}
