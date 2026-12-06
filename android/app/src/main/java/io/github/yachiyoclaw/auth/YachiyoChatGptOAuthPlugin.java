package io.github.yachiyoclaw.auth;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipDescription;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.PersistableBundle;
import android.os.SystemClock;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.rustcore.RustCallResult;
import io.github.yachiyoclaw.rustcore.RustCoreRuntime;
import io.github.yachiyoclaw.security.SecureStorageService;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "YachiyoChatGptAccount")
public final class YachiyoChatGptOAuthPlugin extends Plugin {
    private static final String STORE = "yachiyo_chatgpt_oauth";
    private static final String AAD = "io.github.yachiyoclaw/oauth/chatgpt/v1";
    private static final long CALLBACK_TIMEOUT = 300_000;
    private static final long REFRESH_SKEW = 60_000;
    private static final long FORCE_REFRESH_COALESCE_WINDOW_MS = 5_000;
    private static final int MAX_PROFILES = 20;
    private static final Set<String> AUTHORIZATION_HOSTS = Set.of(
        "auth.openai.com", "auth.x.ai", "accounts.google.com", "claude.com", "claude.ai",
        "platform.claude.com", "console.anthropic.com"
    );
    private final ExecutorService storageWorker = Executors.newSingleThreadExecutor();
    private final ExecutorService callbackWorker = Executors.newSingleThreadExecutor();
    private final SecureStorageService cipher = new SecureStorageService();
    private final ChatGptOAuthClient client = new ChatGptOAuthClient();
    private SharedPreferences storage;
    private Pending pending;
    private String lastError;
    private String lastErrorStage;
    private String lastRefreshedAccountId;
    private long lastRefreshedElapsedMs;
    private volatile boolean destroyed;

    private record Pending(ServerSocket listener, ChatGptOAuthProtocol.Attempt attempt,
                           String accountId, String authorizationUrl, long deadline, boolean loopbackListening) {}
    private String newRegistrationRetryClientId;

    @Override public void load() {
        storage = getContext().getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    @PluginMethod public void status(PluginCall call) {
        submit(call, () -> {
            if (pending != null && SystemClock.elapsedRealtime() >= pending.deadline()) {
                finish(pending, null, "oauth_login_timeout");
            }
            call.resolve(status(readStore()));
        });
    }

    @PluginMethod public void start(PluginCall call) {
        submit(call, () -> {
            String previousUrl = call.getString("replacesAuthorizationUrl");
            Pending previous = previousUrl == null ? null : pending;
            if (previousUrl != null && (previous == null || !previous.authorizationUrl().equals(previousUrl))) {
                throw new ChatGptOAuthClient.OAuthFailure("oauth_login_not_pending");
            }
            JSONObject data = readStore();
            String accountId = previous == null ? call.getString("profileId") : previous.accountId();
            JSONObject account = null;
            if (accountId != null) {
                account = profiles(data).optJSONObject(accountId);
                if (account == null) throw new ChatGptOAuthClient.OAuthFailure("oauth_account_missing");
            } else if (profiles(data).length() >= MAX_PROFILES) {
                throw new ChatGptOAuthClient.OAuthFailure("oauth_account_limit");
            }

            ChatGptOAuthProtocol.AuthMode mode = resolveStartMode(
                call.getString("mode"),
                previous == null ? null : previous.attempt().mode(),
                account == null ? null : authModeOf(account)
            );
            if (mode == ChatGptOAuthProtocol.AuthMode.CODEX) {
                startCodex(call, accountId);
                return;
            }

            boolean requestConsent = account != null && !connected(account) && account.has("idToken");
            String hostId = data.optString("hostId");
            if (hostId.isBlank()) {
                hostId = "urn:uuid:" + UUID.randomUUID();
                data.put("hostId", hostId);
                writeStore(data);
            }
            ServerSocket listener = new ServerSocket();
            try {
                listener.setReuseAddress(true);
                listener.bind(new InetSocketAddress("127.0.0.1", 0), 4);
                listener.setSoTimeout(1000);
                String retryClientId = previous == null ? newRegistrationRetryClientId : previous.attempt().issuedClientId();
                String existingClientId = account == null ? retryClientId : account.optString("clientId");
                if (existingClientId != null && existingClientId.isBlank()) existingClientId = null;
                ChatGptOAuthProtocol.Attempt attempt = ChatGptOAuthProtocol.Attempt.create(
                    listener.getLocalPort(), existingClientId);
                String authUrl = ChatGptOAuthProtocol.authorizationUri(attempt, hostId, requestConsent).toString();
                Pending next = new Pending(listener, attempt, accountId, authUrl,
                    SystemClock.elapsedRealtime() + CALLBACK_TIMEOUT, true);
                // Keep the previous attempt available if preparing the replacement fails.
                cancelPending();
                pending = next;
                newRegistrationRetryClientId = null;
                lastError = null;
                lastErrorStage = null;
                callbackWorker.submit(() -> accept(next));
                call.resolve(new JSObject()
                    .put("authorizationUrl", authUrl)
                    .put("authMode", mode.id)
                    .put("loopbackListening", true));
            } catch (Exception error) {
                if (pending != null && pending.listener() == listener) pending = null;
                close(listener);
                throw error;
            }
        });
    }

    private void startCodex(PluginCall call, String accountId) throws Exception {
        RustCoreRuntime runtime = rustCoreOrNull();
        RustOAuthCall prepareCall = runtime != null ? payload -> runtime.oauthPrepareCodex(payload) : null;
        CodexPrepared prepared = prepareCodexAttemptOrFallback(prepareCall);
        ChatGptOAuthProtocol.Attempt attempt = prepared.attempt();
        String authUrl = prepared.authorizationUrl();
        // Close any previous pending listener first so regenerating a Codex link frees port 1455.
        cancelPending();
        ServerSocket listener = tryBindCodexLoopback();
        boolean loopbackListening = listener != null;
        Pending next = new Pending(listener, attempt, accountId, authUrl,
            SystemClock.elapsedRealtime() + CALLBACK_TIMEOUT, loopbackListening);
        pending = next;
        lastError = null;
        lastErrorStage = null;
        if (listener != null) {
            callbackWorker.submit(() -> accept(next));
        }
        call.resolve(new JSObject()
            .put("authorizationUrl", authUrl)
            .put("authMode", ChatGptOAuthProtocol.AuthMode.CODEX.id)
            .put("loopbackListening", loopbackListening));
    }

    record CodexPrepared(ChatGptOAuthProtocol.Attempt attempt, String authorizationUrl) {}

    @FunctionalInterface
    interface RustOAuthCall {
        RustCallResult invoke(String payloadJson);
    }

    private RustCoreRuntime rustCoreOrNull() {
        try {
            Context ctx = getContext();
            if (ctx == null || !RustCoreRuntime.isNativeLibraryAvailable()) return null;
            RustCoreRuntime runtime = RustCoreRuntime.getInstance(ctx);
            return runtime.isAvailable() ? runtime : null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    static CodexPrepared prepareCodexFromRustCall(RustOAuthCall prepareCall) {
        if (prepareCall == null) return null;
        try {
            RustCallResult result = prepareCall.invoke("{\"mode\":\"codex\"}");
            if (result == null || !result.getOk() || result.getDataJson() == null) return null;
            Map<String, Object> fields = parseRustJsonObject(result.getDataJson());
            if (fields == null) return null;
            return buildCodexAttemptFromRust(
                jsonString(fields, "authorizeUrl"),
                jsonString(fields, "redirectUri"),
                jsonString(fields, "state"),
                jsonString(fields, "verifier")
            );
        } catch (Throwable ignored) {
            return null;
        }
    }

    static CodexPrepared prepareCodexAttemptOrFallback(RustOAuthCall prepareCall) throws Exception {
        CodexPrepared prepared = prepareCodexFromRustCall(prepareCall);
        if (prepared != null) {
            return prepared;
        }
        ChatGptOAuthProtocol.Attempt attempt = ChatGptOAuthProtocol.Attempt.createCodex();
        String authUrl = ChatGptOAuthProtocol.authorizationUri(attempt, null, false).toString();
        return new CodexPrepared(attempt, authUrl);
    }

    static CodexPrepared buildCodexAttemptFromRust(
        String authorizeUrl,
        String redirectUri,
        String state,
        String verifier
    ) {
        if (authorizeUrl == null || redirectUri == null || state == null || verifier == null) return null;
        if (!authorizeUrl.startsWith(ChatGptOAuthProtocol.CODEX_AUTHORIZATION + "?")) return null;
        if (!ChatGptOAuthProtocol.CODEX_REDIRECT_URI.equals(redirectUri)) return null;
        if (state.length() < 16 || state.length() > 512 || verifier.length() < 32 || verifier.length() > 512) {
            return null;
        }
        try {
            URI uri = URI.create(authorizeUrl);
            if (!"https".equals(uri.getScheme()) || !"auth.openai.com".equals(uri.getHost())
                || uri.getPort() != -1 || uri.getRawUserInfo() != null
                || !"/oauth/authorize".equals(uri.getRawPath()) || uri.getRawFragment() != null) {
                return null;
            }
            Map<String, String> params = ChatGptOAuthProtocol.query(uri.getRawQuery());
            if (!"code".equals(params.get("response_type"))
                || !ChatGptOAuthProtocol.equal(params.get("state"), state)
                || !ChatGptOAuthProtocol.CODEX_CLIENT_ID.equals(params.get("client_id"))
                || !ChatGptOAuthProtocol.CODEX_REDIRECT_URI.equals(params.get("redirect_uri"))
                || !"S256".equals(params.get("code_challenge_method"))
                || !ChatGptOAuthProtocol.equal(params.get("code_challenge"), ChatGptOAuthProtocol.s256Challenge(verifier))) {
                return null;
            }
        } catch (Exception invalid) {
            return null;
        }
        ChatGptOAuthProtocol.Attempt attempt = new ChatGptOAuthProtocol.Attempt(
            ChatGptOAuthProtocol.AuthMode.CODEX,
            redirectUri,
            state,
            null,
            verifier,
            ChatGptOAuthProtocol.CODEX_CLIENT_ID
        );
        return new CodexPrepared(attempt, authorizeUrl);
    }

    static ChatGptOAuthProtocol.Callback parseCallbackFromRustCall(
        RustOAuthCall parseCall,
        String callbackInput,
        ChatGptOAuthProtocol.Attempt attempt,
        boolean pasted
    ) {
        if (parseCall == null || attempt == null || callbackInput == null || callbackInput.isBlank()) return null;
        if (!pasted) {
            String trimmed = callbackInput.trim();
            if (!trimmed.startsWith(ChatGptOAuthProtocol.CALLBACK_PATH)
                || trimmed.contains("#")
                || trimmed.contains("://")) {
                return null;
            }
            if (trimmed.length() > ChatGptOAuthProtocol.CALLBACK_PATH.length()
                && trimmed.charAt(ChatGptOAuthProtocol.CALLBACK_PATH.length()) != '?') {
                return null;
            }
        }
        try {
            String requestJson = buildOAuthParseCallbackRequestJson(attempt, callbackInput, pasted);
            RustCallResult result = parseCall.invoke(requestJson);
            if (result == null || !result.getOk() || result.getDataJson() == null) return null;
            Map<String, Object> fields = parseRustJsonObject(result.getDataJson());
            if (fields == null) return null;
            return validateRustParsedCallback(
                attempt,
                jsonBoolean(fields, "denied"),
                jsonString(fields, "code"),
                jsonString(fields, "state"),
                jsonString(fields, "clientId")
            );
        } catch (Throwable ignored) {
            return null;
        }
    }

    static ChatGptOAuthProtocol.Callback parsePastedCallbackOrFallback(
        RustOAuthCall parseCall,
        String callbackUrl,
        ChatGptOAuthProtocol.Attempt attempt
    ) throws ChatGptOAuthClient.OAuthFailure {
        ChatGptOAuthProtocol.Callback callback = parseCallbackFromRustCall(parseCall, callbackUrl, attempt, true);
        if (callback != null) {
            return callback;
        }
        try {
            return ChatGptOAuthProtocol.parsePastedCallback(callbackUrl, attempt);
        } catch (IllegalArgumentException invalid) {
            throw new ChatGptOAuthClient.OAuthFailure(pastedCallbackErrorCode(invalid));
        }
    }

    static ChatGptOAuthProtocol.Callback parseLoopbackCallbackOrFallback(
        RustOAuthCall parseCall,
        String target,
        ChatGptOAuthProtocol.Attempt attempt
    ) {
        ChatGptOAuthProtocol.Callback callback = parseCallbackFromRustCall(parseCall, target, attempt, false);
        if (callback != null) {
            return callback;
        }
        return ChatGptOAuthProtocol.parseCallback(target, attempt);
    }

    static String buildOAuthParseCallbackRequestJson(
        ChatGptOAuthProtocol.Attempt attempt,
        String input,
        boolean pasted
    ) {
        return "{\"mode\":" + quoteJson(attempt.mode().id)
            + ",\"input\":" + quoteJson(input)
            + ",\"expectedRedirectUri\":" + quoteJson(attempt.redirectUri())
            + ",\"expectedState\":" + quoteJson(attempt.state())
            + ",\"pasted\":" + (pasted ? "true" : "false")
            + "}";
    }

    private static String quoteJson(String value) {
        if (value == null) return "null";
        StringBuilder sb = new StringBuilder(value.length() + 8);
        sb.append('"');
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            switch (ch) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (ch < 0x20) {
                        sb.append(String.format(Locale.ROOT, "\\u%04x", (int) ch));
                    } else {
                        sb.append(ch);
                    }
                }
            }
        }
        sb.append('"');
        return sb.toString();
    }

    private static String jsonString(Map<String, Object> fields, String key) {
        Object value = fields.get(key);
        return value instanceof String text ? text : null;
    }

    private static boolean jsonBoolean(Map<String, Object> fields, String key) {
        return Boolean.TRUE.equals(fields.get(key));
    }

    static Map<String, Object> parseRustJsonObject(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.length() < 2 || s.charAt(0) != '{' || s.charAt(s.length() - 1) != '}') return null;
        Map<String, Object> fields = new LinkedHashMap<>();
        int i = skipJsonWs(s, 1, s.length() - 1);
        int end = s.length() - 1;
        if (i >= end) return fields;
        while (i < end) {
            if (s.charAt(i) != '"') return null;
            int keyEnd = findJsonStringEnd(s, i, end);
            if (keyEnd < 0) return null;
            String key = unescapeJsonString(s, i, keyEnd);
            if (key == null) return null;
            i = skipJsonWs(s, keyEnd, end);
            if (i >= end || s.charAt(i) != ':') return null;
            i = skipJsonWs(s, i + 1, end);
            if (i >= end) return null;
            char first = s.charAt(i);
            if (first == '"') {
                int valEnd = findJsonStringEnd(s, i, end);
                if (valEnd < 0) return null;
                String val = unescapeJsonString(s, i, valEnd);
                if (val == null) return null;
                fields.put(key, val);
                i = valEnd;
            } else if (first == '{' || first == '[') {
                int containerEnd = findBalancedJsonEnd(s, i, end);
                if (containerEnd < 0) return null;
                i = containerEnd;
            } else {
                int valStart = i;
                while (i < end && s.charAt(i) != ',' && s.charAt(i) != '}' && !Character.isWhitespace(s.charAt(i))) {
                    i += 1;
                }
                if (i == valStart) return null;
                String token = s.substring(valStart, i);
                if ("true".equals(token)) {
                    fields.put(key, Boolean.TRUE);
                } else if ("false".equals(token)) {
                    fields.put(key, Boolean.FALSE);
                } else if (!"null".equals(token) && !token.matches("-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")) {
                    return null;
                }
            }
            i = skipJsonWs(s, i, end);
            if (i >= end) break;
            if (s.charAt(i) != ',') return null;
            i = skipJsonWs(s, i + 1, end);
            if (i >= end) return null;
        }
        return fields;
    }

    private static int skipJsonWs(String s, int start, int end) {
        int i = start;
        while (i < end && Character.isWhitespace(s.charAt(i))) i += 1;
        return i;
    }

    private static int findJsonStringEnd(String s, int start, int end) {
        int i = start + 1;
        while (i < end) {
            char ch = s.charAt(i);
            if (ch == '\\') {
                if (i + 1 >= end) return -1;
                i += 2;
                continue;
            }
            if (ch == '"') return i + 1;
            if (ch < 0x20) return -1;
            i += 1;
        }
        return -1;
    }

    private static int findBalancedJsonEnd(String s, int start, int end) {
        int depth = 0;
        int i = start;
        while (i < end) {
            char ch = s.charAt(i);
            if (ch == '"') {
                int strEnd = findJsonStringEnd(s, i, end);
                if (strEnd < 0) return -1;
                i = strEnd;
                continue;
            }
            if (ch == '{' || ch == '[') {
                depth += 1;
            } else if (ch == '}' || ch == ']') {
                depth -= 1;
                if (depth < 0) return -1;
                if (depth == 0) return i + 1;
            }
            i += 1;
        }
        return -1;
    }

    private static String unescapeJsonString(String s, int start, int end) {
        if (end - start < 2 || s.charAt(start) != '"' || s.charAt(end - 1) != '"') return null;
        StringBuilder sb = new StringBuilder(end - start - 2);
        int i = start + 1;
        int limit = end - 1;
        while (i < limit) {
            char ch = s.charAt(i);
            if (ch == '\\') {
                if (i + 1 >= limit) return null;
                char esc = s.charAt(i + 1);
                switch (esc) {
                    case '"' -> { sb.append('"'); i += 2; }
                    case '\\' -> { sb.append('\\'); i += 2; }
                    case '/' -> { sb.append('/'); i += 2; }
                    case 'b' -> { sb.append('\b'); i += 2; }
                    case 'f' -> { sb.append('\f'); i += 2; }
                    case 'n' -> { sb.append('\n'); i += 2; }
                    case 'r' -> { sb.append('\r'); i += 2; }
                    case 't' -> { sb.append('\t'); i += 2; }
                    case 'u' -> {
                        if (i + 6 > limit) return null;
                        int codePoint;
                        try {
                            codePoint = Integer.parseInt(s.substring(i + 2, i + 6), 16);
                        } catch (NumberFormatException invalid) {
                            return null;
                        }
                        sb.append((char) codePoint);
                        i += 6;
                    }
                    default -> { return null; }
                }
            } else {
                sb.append(ch);
                i += 1;
            }
        }
        return sb.toString();
    }

    static ChatGptOAuthProtocol.Callback validateRustParsedCallback(
        ChatGptOAuthProtocol.Attempt attempt,
        boolean denied,
        String code,
        String state,
        String clientId
    ) {
        if (attempt == null) return null;
        if (!ChatGptOAuthProtocol.equal(state, attempt.state())) return null;
        if (denied) return new ChatGptOAuthProtocol.Callback(null, null, true);
        if (code == null || code.isBlank() || code.length() > 8192) return null;
        String resolvedClientId;
        if (attempt.mode() == ChatGptOAuthProtocol.AuthMode.CODEX) {
            if (clientId != null && !clientId.isBlank()
                && !ChatGptOAuthProtocol.equal(clientId, ChatGptOAuthProtocol.CODEX_CLIENT_ID)) {
                return null;
            }
            resolvedClientId = ChatGptOAuthProtocol.CODEX_CLIENT_ID;
        } else {
            if (attempt.issuedClientId() != null) {
                if (clientId != null && !clientId.isBlank()
                    && !ChatGptOAuthProtocol.equal(clientId, attempt.issuedClientId())) {
                    return null;
                }
                resolvedClientId = attempt.issuedClientId();
            } else {
                resolvedClientId = clientId;
            }
            if (resolvedClientId == null || !resolvedClientId.matches("oaiapp_[A-Za-z0-9_-]{1,256}")) {
                return null;
            }
        }
        return new ChatGptOAuthProtocol.Callback(code, resolvedClientId, false);
    }

    private static ServerSocket tryBindCodexLoopback() {
        ServerSocket listener = null;
        try {
            listener = new ServerSocket();
            listener.setReuseAddress(true);
            listener.bind(new InetSocketAddress("127.0.0.1", ChatGptOAuthProtocol.CODEX_CALLBACK_PORT), 4);
            listener.setSoTimeout(1000);
            return listener;
        } catch (IOException unavailable) {
            if (listener != null) close(listener);
            // Port 1455 may be occupied by another process; manual callback URL paste still works.
            return null;
        }
    }

    static ChatGptOAuthProtocol.AuthMode resolveStartMode(
        String requestedMode,
        ChatGptOAuthProtocol.AuthMode previousMode,
        ChatGptOAuthProtocol.AuthMode existingAccountMode
    ) throws ChatGptOAuthClient.OAuthFailure {
        if (previousMode != null) return previousMode;
        ChatGptOAuthProtocol.AuthMode parsed = null;
        if (requestedMode != null && !requestedMode.isBlank()) {
            try {
                parsed = ChatGptOAuthProtocol.AuthMode.parse(requestedMode);
            } catch (IllegalArgumentException invalid) {
                throw new ChatGptOAuthClient.OAuthFailure("oauth_invalid_auth_mode");
            }
        }
        if (existingAccountMode != null) {
            if (parsed != null && parsed != existingAccountMode) {
                throw new ChatGptOAuthClient.OAuthFailure("oauth_mode_mismatch");
            }
            return existingAccountMode;
        }
        return parsed != null ? parsed : ChatGptOAuthProtocol.AuthMode.CHATGPT;
    }

    @PluginMethod public void submitCallback(PluginCall call) {
        submit(call, () -> {
            Pending current = pending;
            if (current == null) throw new ChatGptOAuthClient.OAuthFailure("oauth_login_not_pending");
            if (SystemClock.elapsedRealtime() >= current.deadline()) {
                finish(current, null, "oauth_login_timeout");
                throw new ChatGptOAuthClient.OAuthFailure("oauth_login_timeout");
            }
            RustCoreRuntime runtime = rustCoreOrNull();
            RustOAuthCall parseCall = runtime != null ? payload -> runtime.oauthParseCallback(payload) : null;
            ChatGptOAuthProtocol.Callback callback = parsePastedCallbackOrFallback(
                parseCall,
                call.getString("callbackUrl"),
                current.attempt()
            );
            finish(current, callback, null);
            if (lastError != null) throw new ChatGptOAuthClient.OAuthFailure(lastError);
            call.resolve();
        });
    }

    static String pastedCallbackErrorCode(IllegalArgumentException error) {
        String reason = error.getMessage();
        if (reason == null) return "oauth_invalid_callback";
        return switch (reason) {
            case "invalid_callback_state" -> "oauth_callback_state_mismatch";
            case "unexpected_callback_address" -> "oauth_callback_address_mismatch";
            case "invalid_issued_client", "wrong_client_id" -> "oauth_callback_client_mismatch";
            default -> "oauth_invalid_callback";
        };
    }

    @PluginMethod public void copyAuthorizationLink(PluginCall call) {
        String value = call.getString("url", "");
        try {
            URI uri = URI.create(value);
            if (value.length() > 16_384 || !"https".equals(uri.getScheme()) || uri.getHost() == null
                || !AUTHORIZATION_HOSTS.contains(uri.getHost()) || uri.getPort() != -1
                || uri.getRawUserInfo() != null || uri.getRawFragment() != null || uri.getRawQuery() == null) {
                call.reject("oauth_invalid_authorization_url");
                return;
            }
        } catch (IllegalArgumentException invalid) {
            call.reject("oauth_invalid_authorization_url");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("oauth_clipboard_unavailable");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
                if (clipboard == null) {
                    call.reject("oauth_clipboard_unavailable");
                    return;
                }
                ClipData clip = ClipData.newPlainText("Sign-in link", value);
                PersistableBundle extras = new PersistableBundle();
                // Hide the authorization session from Android's clipboard preview.
                extras.putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true);
                clip.getDescription().setExtras(extras);
                clipboard.setPrimaryClip(clip);
                call.resolve();
            } catch (RuntimeException unavailable) {
                call.reject("oauth_clipboard_unavailable");
            }
        });
    }

    @PluginMethod public void cancel(PluginCall call) {
        submit(call, () -> {
            cancelPending();
            newRegistrationRetryClientId = null;
            lastError = null;
            lastErrorStage = null;
            call.resolve();
        });
    }

    @PluginMethod public void select(PluginCall call) {
        submit(call, () -> {
            JSONObject data = readStore();
            String accountId = call.getString("profileId", "");
            if (!connected(profiles(data).optJSONObject(accountId))) {
                throw new ChatGptOAuthClient.OAuthFailure("oauth_account_reconnect_required");
            }
            data.put("active", accountId);
            writeStore(data);
            call.resolve();
        });
    }

    @PluginMethod public void signOut(PluginCall call) {
        submit(call, () -> {
            cancelPending();
            JSONObject data = readStore();
            String accountId = call.getString("profileId", data.optString("active"));
            JSONObject account = profiles(data).optJSONObject(accountId);
            lastError = null;
            lastErrorStage = null;
            boolean revoked = true;
            if (account != null) {
                String refreshToken = account.optString("refreshToken");
                // The serial worker pauses requests for this account until sign-out completes.
                if (!refreshToken.isBlank()) {
                    revoked = client.revoke(clientIdOf(account), refreshToken);
                }
                clearSession(data, accountId, account);
                if (accountId.equals(lastRefreshedAccountId)) {
                    lastRefreshedAccountId = null;
                    lastRefreshedElapsedMs = 0L;
                }
                writeStore(data);
            }
            call.resolve(new JSObject().put("revoked", revoked));
        });
    }

    @PluginMethod public void removeProfile(PluginCall call) {
        submit(call, () -> {
            JSONObject data = readStore();
            String accountId = call.getString("profileId", "");
            JSONObject accounts = profiles(data);
            JSONObject account = accounts.optJSONObject(accountId);
            if (pending != null && accountId.equals(pending.accountId())) {
                cancelPending();
            }
            lastError = null;
            lastErrorStage = null;
            boolean revoked = true;
            if (account != null) {
                String refreshToken = account.optString("refreshToken");
                if (!refreshToken.isBlank()) {
                    revoked = client.revoke(clientIdOf(account), refreshToken);
                }
                accounts.remove(accountId);
                if (accountId.equals(data.optString("active"))) {
                    data.remove("active");
                }
                if (accountId.equals(lastRefreshedAccountId)) {
                    lastRefreshedAccountId = null;
                    lastRefreshedElapsedMs = 0L;
                }
                writeStore(data);
            }
            call.resolve(new JSObject().put("revoked", revoked));
        });
    }

    @PluginMethod public void getAccessToken(PluginCall call) {
        submit(call, () -> {
            boolean forceRefresh = Boolean.TRUE.equals(call.getBoolean("forceRefresh", false));
            String staleAccessToken = call.getString("staleAccessToken");
            JSONObject data = readStore();
            String accountId = data.optString("active");
            JSONObject account = profiles(data).optJSONObject(accountId);
            if (!connected(account)) throw new ChatGptOAuthClient.OAuthFailure("oauth_account_reconnect_required");
            ChatGptOAuthProtocol.AuthMode mode = authModeOf(account);
            long now = System.currentTimeMillis();
            long elapsedNow = SystemClock.elapsedRealtime();
            String accessToken = account.optString("accessToken");
            long expiresAt = account.optLong("expiresAt");
            boolean recentlyRefreshed = accountId.equals(lastRefreshedAccountId)
                && lastRefreshedElapsedMs > 0
                && elapsedNow - lastRefreshedElapsedMs < FORCE_REFRESH_COALESCE_WINDOW_MS;
            boolean needsRefresh = shouldRefreshAccessToken(
                forceRefresh, accessToken, staleAccessToken, expiresAt, now, REFRESH_SKEW, recentlyRefreshed);
            if (needsRefresh) {
                try {
                    ChatGptOAuthClient.Tokens refreshed = client.refresh(
                        mode, clientIdOf(account), account.getString("refreshToken"), account.optString("scope"));
                    if (mode == ChatGptOAuthProtocol.AuthMode.CHATGPT
                        && !ChatGptOAuthProtocol.isPlanGranted(refreshed.scope())) {
                        throw new ChatGptOAuthClient.OAuthFailure("oauth_chatgpt_plan_permission_required");
                    }
                    // Persist the rotated refresh token before releasing any request to the renderer.
                    updateSession(account, refreshed);
                    if (mode == ChatGptOAuthProtocol.AuthMode.CODEX) {
                        updateCodexMetadata(account, refreshed);
                    }
                    writeStore(data);
                    accessToken = refreshed.accessToken();
                    lastRefreshedAccountId = accountId;
                    lastRefreshedElapsedMs = SystemClock.elapsedRealtime();
                } catch (ChatGptOAuthClient.OAuthFailure error) {
                    if (unusableSession(error.code())) {
                        clearSession(data, accountId, account);
                        writeStore(data);
                        if (accountId.equals(lastRefreshedAccountId)) {
                            lastRefreshedAccountId = null;
                            lastRefreshedElapsedMs = 0L;
                        }
                        throw new ChatGptOAuthClient.OAuthFailure("oauth_account_reconnect_required");
                    }
                    if (forceRefresh || accessToken.isBlank() || expiresAt <= now) throw error;
                }
            }
            JSObject result = new JSObject()
                .put("accessToken", accessToken)
                .put("authMode", mode.id);
            String chatgptAccountId = account.optString("chatgptAccountId");
            if (!chatgptAccountId.isBlank()) {
                result.put("accountId", chatgptAccountId);
            }
            call.resolve(result);
        });
    }

    static boolean shouldRefreshAccessToken(
        boolean forceRefresh,
        String currentAccessToken,
        String staleAccessToken,
        long expiresAtMs,
        long nowMs,
        long refreshSkewMs,
        boolean recentlyRefreshed
    ) {
        if (currentAccessToken == null || currentAccessToken.isBlank()) return true;
        if (expiresAtMs - nowMs <= refreshSkewMs) return true;
        if (!forceRefresh) return false;
        // Another concurrent request already rotated past the failing token: reuse the fresh token.
        if (staleAccessToken != null && !staleAccessToken.isBlank()
            && !ChatGptOAuthProtocol.equal(currentAccessToken, staleAccessToken)) {
            return false;
        }
        // Without a stale token marker, coalesce rapid duplicate forceRefresh calls within the window.
        return !recentlyRefreshed;
    }

    private void accept(Pending current) {
        ServerSocket listener = current.listener();
        try (listener) {
            while (!listener.isClosed() && SystemClock.elapsedRealtime() < current.deadline()) {
                try (Socket socket = listener.accept()) {
                    socket.setSoTimeout(1500);
                    try {
                        ChatGptOAuthProtocol.Callback callback = readCallback(socket, current);
                        if (callback == null) continue;
                        dispatch(() -> finish(current, callback, null));
                        return;
                    } catch (IOException ignored) {
                        // A browser preflight or disconnected local client does not consume the attempt.
                    }
                } catch (SocketTimeoutException ignored) {
                    // Check the deadline and accept again.
                }
            }
            dispatch(() -> finish(current, null, "oauth_login_timeout"));
        } catch (IOException ignored) {
            dispatch(() -> finish(current, null, "oauth_callback_unavailable"));
        }
    }

    private ChatGptOAuthProtocol.Callback readCallback(Socket socket, Pending current) throws IOException {
        InputStream input = new java.io.BufferedInputStream(socket.getInputStream());
        long deadline = SystemClock.elapsedRealtime() + 3000;
        try {
            String[] request = line(input, 16384, deadline).split(" ", -1);
            if (request.length != 3 || !"GET".equals(request[0])
                || !("HTTP/1.1".equals(request[2]) || "HTTP/1.0".equals(request[2]))) {
                throw new IllegalArgumentException("invalid_request_line");
            }
            String host = null;
            int remaining = 8192;
            for (;;) {
                String header = line(input, remaining, deadline);
                if (header.isEmpty()) break;
                remaining -= header.length() + 2;
                if (header.regionMatches(true, 0, "Host:", 0, 5)) {
                    if (host != null) throw new IllegalArgumentException("duplicate_host");
                    host = header.substring(5).trim();
                }
            }
            if (!ChatGptOAuthProtocol.isAllowedLoopbackHost(host, current.attempt(), current.listener().getLocalPort())) {
                throw new IllegalArgumentException("unexpected_host");
            }
            RustCoreRuntime runtime = rustCoreOrNull();
            RustOAuthCall parseCall = runtime != null ? payload -> runtime.oauthParseCallback(payload) : null;
            ChatGptOAuthProtocol.Callback callback = parseLoopbackCallbackOrFallback(
                parseCall,
                request[1],
                current.attempt()
            );
            respond(socket, 200, callback.denied()
                ? "Authorization was canceled. Return to Yachiyo Claw."
                : "Authorization response received. Return to Yachiyo Claw to finish sign-in.");
            return callback;
        } catch (IllegalArgumentException ignored) {
            respond(socket, 400, "Invalid authorization callback.");
            return null;
        }
    }

    private static String line(InputStream input, int max, long deadline) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        while (buffer.size() <= max) {
            if (SystemClock.elapsedRealtime() >= deadline) throw new SocketTimeoutException();
            int next = input.read();
            if (next == -1) throw new IllegalArgumentException("incomplete_request");
            if (next == '\r') {
                if (input.read() != '\n') throw new IllegalArgumentException("invalid_line_ending");
                return new String(buffer.toByteArray(), StandardCharsets.US_ASCII);
            }
            if (next < 32 || next > 126) throw new IllegalArgumentException("invalid_request_character");
            buffer.write(next);
        }
        throw new IllegalArgumentException("request_line_too_long");
    }

    private static void respond(Socket socket, int status, String text) throws IOException {
        byte[] body = text.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + (status == 200 ? " OK" : " Bad Request") + "\r\n"
            + "Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n"
            + "X-Content-Type-Options: nosniff\r\nConnection: close\r\nContent-Length: " + body.length + "\r\n\r\n";
        socket.getOutputStream().write(header.getBytes(StandardCharsets.US_ASCII));
        socket.getOutputStream().write(body);
        socket.getOutputStream().flush();
    }

    private void finish(Pending current, ChatGptOAuthProtocol.Callback callback, String error) {
        if (pending != current || destroyed) return;
        // Both callback paths use this serial worker. Consume before contacting the token endpoint.
        cancelPending();
        String stage = "exchange";
        ChatGptOAuthProtocol.AuthMode mode = current.attempt().mode();
        try {
            if (SystemClock.elapsedRealtime() >= current.deadline()) {
                lastError = "oauth_login_timeout";
                lastErrorStage = null;
                return;
            }
            if (callback == null || callback.denied()) {
                lastError = error != null ? error : "oauth_access_denied";
                lastErrorStage = null;
                return;
            }
            ChatGptOAuthClient.Tokens tokens = client.exchange(current.attempt(), callback);
            stage = "identity";
            ChatGptOAuthClient.Identity identity = client.validateIdentity(
                tokens.idToken(), callback.clientId(), current.attempt().nonce());
            ChatGptOAuthClient.AuthClaims accessClaims = ChatGptOAuthClient.extractJwtClaims(tokens.accessToken());
            String email = !identity.email().isBlank() ? identity.email() : accessClaims.email();
            String chatgptAccountId = !identity.chatgptAccountId().isBlank()
                ? identity.chatgptAccountId() : accessClaims.chatgptAccountId();
            String planType = !identity.planType().isBlank() ? identity.planType() : accessClaims.planType();

            stage = "store";
            JSONObject data = readStore();
            JSONObject accounts = profiles(data);
            String accountId = current.accountId();
            JSONObject account;
            if (accountId == null && mode == ChatGptOAuthProtocol.AuthMode.CODEX) {
                accountId = findExistingCodexProfile(accounts, identity.subject(), chatgptAccountId);
            }
            if (accountId == null) {
                if (accounts.length() >= MAX_PROFILES) {
                    throw new ChatGptOAuthClient.OAuthFailure("oauth_account_limit");
                }
                accountId = UUID.randomUUID().toString();
                account = new JSONObject()
                    .put("authMode", mode.id)
                    .put("clientId", callback.clientId())
                    .put("subject", identity.subject());
                accounts.put(accountId, account);
            } else {
                account = accounts.getJSONObject(accountId);
                if (!ChatGptOAuthProtocol.equal(account.getString("subject"), identity.subject())) {
                    throw new ChatGptOAuthClient.OAuthFailure("oauth_account_mismatch");
                }
                account.put("authMode", mode.id);
                account.put("clientId", callback.clientId());
            }
            if (destroyed) return;
            if (!email.isBlank()) account.put("email", email);
            if (!chatgptAccountId.isBlank()) account.put("chatgptAccountId", chatgptAccountId);
            if (!planType.isBlank()) account.put("planType", planType);
            if (!tokens.idToken().isBlank()) account.put("idToken", tokens.idToken());
            if (mode == ChatGptOAuthProtocol.AuthMode.CODEX || ChatGptOAuthProtocol.isPlanGranted(tokens.scope())) {
                updateSession(account, tokens);
                data.put("active", accountId);
                lastError = null;
                lastErrorStage = null;
            } else {
                clearTokens(data, accountId, account);
                account.put("idToken", tokens.idToken());
                lastError = "oauth_chatgpt_plan_permission_required";
                lastErrorStage = null;
            }
            writeStore(data);
        } catch (Exception failure) {
            lastError = safeError(failure);
            lastErrorStage = stage;
            if (mode == ChatGptOAuthProtocol.AuthMode.CHATGPT && current.accountId() == null && callback != null
                && ("oauth_invalid_grant".equals(lastError)
                    || "oauth_network_error".equals(lastError) || "oauth_rate_limited".equals(lastError))) {
                // A fresh authorization can reuse this registration. Never replay the old code after an ambiguous exchange.
                newRegistrationRetryClientId = callback.clientId();
            }
        }
    }

    private static String findExistingCodexProfile(JSONObject accounts, String subject, String chatgptAccountId) {
        Iterator<String> ids = accounts.keys();
        while (ids.hasNext()) {
            String id = ids.next();
            JSONObject existing = accounts.optJSONObject(id);
            if (existing == null || authModeOf(existing) != ChatGptOAuthProtocol.AuthMode.CODEX) continue;
            if (!ChatGptOAuthProtocol.equal(existing.optString("subject"), subject)) continue;
            String existingChatGptId = existing.optString("chatgptAccountId");
            if (chatgptAccountId.equals(existingChatGptId)) {
                return id;
            }
        }
        return null;
    }

    private static void updateCodexMetadata(JSONObject account, ChatGptOAuthClient.Tokens refreshed) throws Exception {
        ChatGptOAuthClient.AuthClaims idClaims = ChatGptOAuthClient.extractJwtClaims(refreshed.idToken());
        ChatGptOAuthClient.AuthClaims accessClaims = ChatGptOAuthClient.extractJwtClaims(refreshed.accessToken());
        if (!refreshed.idToken().isBlank()) account.put("idToken", refreshed.idToken());
        String email = !idClaims.email().isBlank() ? idClaims.email() : accessClaims.email();
        String chatgptAccountId = !idClaims.chatgptAccountId().isBlank()
            ? idClaims.chatgptAccountId() : accessClaims.chatgptAccountId();
        String planType = !idClaims.planType().isBlank() ? idClaims.planType() : accessClaims.planType();
        if (!email.isBlank()) account.put("email", email);
        if (!chatgptAccountId.isBlank()) account.put("chatgptAccountId", chatgptAccountId);
        if (!planType.isBlank()) account.put("planType", planType);
    }

    private static ChatGptOAuthProtocol.AuthMode authModeOf(JSONObject account) {
        if (account == null) return ChatGptOAuthProtocol.AuthMode.CHATGPT;
        try {
            return ChatGptOAuthProtocol.AuthMode.parse(account.optString("authMode", "chatgpt"));
        } catch (IllegalArgumentException ignored) {
            return ChatGptOAuthProtocol.AuthMode.CHATGPT;
        }
    }

    private static String clientIdOf(JSONObject account) {
        String stored = account.optString("clientId");
        if (!stored.isBlank()) return stored;
        return authModeOf(account) == ChatGptOAuthProtocol.AuthMode.CODEX
            ? ChatGptOAuthProtocol.CODEX_CLIENT_ID
            : ChatGptOAuthProtocol.INITIAL_CLIENT_ID;
    }

    private static void updateSession(JSONObject account, ChatGptOAuthClient.Tokens tokens) throws Exception {
        account.put("accessToken", tokens.accessToken());
        account.put("refreshToken", tokens.refreshToken());
        account.put("expiresAt", tokens.expiresAt());
        account.put("scope", tokens.scope());
    }

    private static void clearSession(JSONObject data, String accountId, JSONObject account) throws Exception {
        clearTokens(data, accountId, account);
        account.remove("idToken");
    }

    private static void clearTokens(JSONObject data, String accountId, JSONObject account) throws Exception {
        account.remove("accessToken");
        account.remove("refreshToken");
        account.remove("expiresAt");
        account.remove("scope");
        if (accountId.equals(data.optString("active"))) data.remove("active");
    }

    private static boolean connected(JSONObject account) {
        if (account == null || account.optString("refreshToken").isBlank()) return false;
        if (authModeOf(account) == ChatGptOAuthProtocol.AuthMode.CODEX) return true;
        return ChatGptOAuthProtocol.isPlanGranted(account.optString("scope"));
    }

    private static boolean unusableSession(String code) {
        return switch (code) {
            case "oauth_invalid_grant", "oauth_invalid_client", "oauth_chatgpt_plan_permission_required",
                 "oauth_invalid_refresh_token", "oauth_token_expired", "oauth_refresh_token_expired",
                 "oauth_refresh_token_invalidated", "oauth_refresh_token_reused" -> true;
            default -> false;
        };
    }

    private JSObject status(JSONObject data) throws Exception {
        JSONArray output = new JSONArray();
        JSONObject accounts = profiles(data);
        Iterator<String> ids = accounts.keys();
        while (ids.hasNext()) {
            String accountId = ids.next();
            JSONObject account = accounts.getJSONObject(accountId);
            ChatGptOAuthProtocol.AuthMode mode = authModeOf(account);
            boolean isConnected = connected(account);
            JSObject entry = new JSObject()
                .put("id", accountId)
                .put("email", account.optString("email"))
                .put("authMode", mode.id)
                .put("connected", isConnected)
                .put("planPermissionRequired",
                    mode == ChatGptOAuthProtocol.AuthMode.CHATGPT && !isConnected && account.has("idToken"));
            String chatgptAccountId = account.optString("chatgptAccountId");
            if (!chatgptAccountId.isBlank()) entry.put("accountId", chatgptAccountId);
            String planType = account.optString("planType");
            if (!planType.isBlank()) entry.put("planType", planType);
            output.put(entry);
        }
        JSObject result = new JSObject().put("profiles", output).put("pending", pending != null);
        if (pending != null) {
            result.put("authorizationUrl", pending.authorizationUrl());
            result.put("pendingAuthMode", pending.attempt().mode().id);
            result.put("loopbackListening", pending.loopbackListening());
        }
        if (data.has("active")) result.put("activeProfileId", data.getString("active"));
        if (lastError != null) {
            result.put("error", lastError);
            if (lastErrorStage != null) result.put("errorStage", lastErrorStage);
        }
        return result;
    }

    private static JSONObject profiles(JSONObject data) throws Exception { return data.getJSONObject("profiles"); }

    private JSONObject readStore() throws Exception {
        String encrypted = storage.getString("profiles", null);
        return encrypted == null ? new JSONObject().put("profiles", new JSONObject()) : new JSONObject(cipher.decrypt(encrypted, AAD));
    }

    private void writeStore(JSONObject data) throws Exception {
        String encrypted = cipher.encrypt(data.toString(), AAD);
        if (!storage.edit().putString("profiles", encrypted).commit()) {
            throw new ChatGptOAuthClient.OAuthFailure("oauth_storage_error");
        }
    }

    private void cancelPending() {
        if (pending != null && pending.listener() != null) close(pending.listener());
        pending = null;
    }

    private static void close(ServerSocket listener) {
        try { listener.close(); } catch (IOException ignored) { }
    }

    private interface Operation { void run() throws Exception; }

    private void submit(PluginCall call, Operation operation) {
        dispatch(() -> {
            try {
                operation.run();
            } catch (Exception error) {
                String code = safeError(error);
                call.reject(code, code);
            }
        });
    }

    private void dispatch(Runnable work) {
        if (!storageWorker.isShutdown()) {
            try { storageWorker.submit(work); } catch (java.util.concurrent.RejectedExecutionException ignored) { }
        }
    }

    private static String safeError(Exception error) {
        return error instanceof ChatGptOAuthClient.OAuthFailure failure ? failure.code() : "oauth_operation_failed";
    }

    @Override protected void handleOnDestroy() {
        destroyed = true;
        dispatch(this::cancelPending);
        storageWorker.shutdown();
        callbackWorker.shutdownNow();
        super.handleOnDestroy();
    }
}
