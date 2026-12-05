package io.github.yachiyoclaw.auth;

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
    private static final long CALLBACK_TIMEOUT = 180_000;
    private static final long REFRESH_SKEW = 60_000;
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
    private volatile boolean destroyed;

    private record Pending(ServerSocket listener, ChatGptOAuthProtocol.Attempt attempt,
                           String accountId, String authorizationUrl, long deadline) {}
    private String newRegistrationRetryClientId;

    @Override public void load() {
        storage = getContext().getSharedPreferences(STORE, Context.MODE_PRIVATE);
    }

    @PluginMethod public void status(PluginCall call) {
        submit(call, () -> call.resolve(status(readStore())));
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
            boolean requestConsent = account != null && !connected(account) && account.has("idToken");
            String hostId = data.optString("hostId");
            if (hostId.isBlank()) {
                hostId = "urn:uuid:" + UUID.randomUUID();
                data.put("hostId", hostId);
                writeStore(data);
            }
            ServerSocket listener = new ServerSocket();
            try {
                listener.bind(new InetSocketAddress("127.0.0.1", 0), 4);
                listener.setSoTimeout(1000);
                String retryClientId = previous == null ? newRegistrationRetryClientId : previous.attempt().issuedClientId();
                ChatGptOAuthProtocol.Attempt attempt = ChatGptOAuthProtocol.Attempt.create(listener.getLocalPort(),
                    account == null ? retryClientId : account.getString("clientId"));
                String authUrl = ChatGptOAuthProtocol.authorizationUri(attempt, hostId, requestConsent).toString();
                Pending next = new Pending(listener, attempt, accountId, authUrl,
                    SystemClock.elapsedRealtime() + CALLBACK_TIMEOUT);
                callbackWorker.submit(() -> accept(next));
                // Keep the previous attempt available if preparing the replacement fails.
                cancelPending();
                pending = next;
                newRegistrationRetryClientId = null;
                lastError = null;
                lastErrorStage = null;
                call.resolve(new JSObject().put("authorizationUrl", authUrl));
            } catch (Exception error) {
                if (pending != null && pending.listener() == listener) pending = null;
                close(listener);
                throw error;
            }
        });
    }

    @PluginMethod public void submitCallback(PluginCall call) {
        submit(call, () -> {
            Pending current = pending;
            if (current == null) throw new ChatGptOAuthClient.OAuthFailure("oauth_login_not_pending");
            if (SystemClock.elapsedRealtime() >= current.deadline()) {
                finish(current, null, "oauth_login_timeout");
                throw new ChatGptOAuthClient.OAuthFailure("oauth_login_timeout");
            }
            ChatGptOAuthProtocol.Callback callback;
            try {
                callback = ChatGptOAuthProtocol.parsePastedCallback(call.getString("callbackUrl"), current.attempt());
            } catch (IllegalArgumentException invalid) {
                throw new ChatGptOAuthClient.OAuthFailure(pastedCallbackErrorCode(invalid));
            }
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
        getActivity().runOnUiThread(() -> {
            try {
                ClipboardManager clipboard = getContext().getSystemService(ClipboardManager.class);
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
            boolean revoked = true;
            if (account != null) {
                String refreshToken = account.optString("refreshToken");
                // The serial worker pauses requests for this account until sign-out completes.
                if (!refreshToken.isBlank()) revoked = client.revoke(account.getString("clientId"), refreshToken);
                clearSession(data, accountId, account);
                writeStore(data);
            }
            call.resolve(new JSObject().put("revoked", revoked));
        });
    }

    @PluginMethod public void getAccessToken(PluginCall call) {
        submit(call, () -> {
            JSONObject data = readStore();
            String accountId = data.optString("active");
            JSONObject account = profiles(data).optJSONObject(accountId);
            if (!connected(account)) throw new ChatGptOAuthClient.OAuthFailure("oauth_account_reconnect_required");
            long now = System.currentTimeMillis();
            String accessToken = account.optString("accessToken");
            long expiresAt = account.optLong("expiresAt");
            if (accessToken.isBlank() || expiresAt - now <= REFRESH_SKEW) {
                try {
                    ChatGptOAuthClient.Tokens refreshed = client.refresh(account.getString("clientId"),
                        account.getString("refreshToken"), account.getString("scope"));
                    if (!ChatGptOAuthProtocol.isPlanGranted(refreshed.scope())) {
                        throw new ChatGptOAuthClient.OAuthFailure("oauth_chatgpt_plan_permission_required");
                    }
                    // Persist the rotated refresh token before releasing any request to the renderer.
                    updateSession(account, refreshed);
                    writeStore(data);
                    accessToken = refreshed.accessToken();
                } catch (ChatGptOAuthClient.OAuthFailure error) {
                    if (unusableSession(error.code())) {
                        clearSession(data, accountId, account);
                        writeStore(data);
                        throw new ChatGptOAuthClient.OAuthFailure("oauth_account_reconnect_required");
                    }
                    if (accessToken.isBlank() || expiresAt <= now) throw error;
                }
            }
            call.resolve(new JSObject().put("accessToken", accessToken));
        });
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
            if (!("127.0.0.1:" + current.listener().getLocalPort()).equals(host)) {
                throw new IllegalArgumentException("unexpected_host");
            }
            ChatGptOAuthProtocol.Callback callback = ChatGptOAuthProtocol.parseCallback(request[1], current.attempt());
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
        String header = "HTTP/1.1 " + status + (status == 200 ? " OK" : " Bad Request") + "\r\n"
            + "Content-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n"
            + "X-Content-Type-Options: nosniff\r\nConnection: close\r\nContent-Length: " + text.length() + "\r\n\r\n";
        socket.getOutputStream().write((header + text).getBytes(StandardCharsets.US_ASCII));
        socket.getOutputStream().flush();
    }

    private void finish(Pending current, ChatGptOAuthProtocol.Callback callback, String error) {
        if (pending != current || destroyed) return;
        // Both callback paths use this serial worker. Consume before contacting the token endpoint.
        cancelPending();
        String stage = "exchange";
        try {
            if (SystemClock.elapsedRealtime() >= current.deadline()) {
                lastError = "oauth_login_timeout";
                return;
            }
            if (callback == null || callback.denied()) {
                lastError = error != null ? error : "oauth_access_denied";
                return;
            }
            ChatGptOAuthClient.Tokens tokens = client.exchange(current.attempt(), callback);
            stage = "identity";
            ChatGptOAuthClient.Identity identity = client.validateIdentity(tokens.idToken(), callback.clientId(), current.attempt().nonce());
            stage = "store";
            JSONObject data = readStore();
            JSONObject accounts = profiles(data);
            String accountId = current.accountId();
            JSONObject account;
            if (accountId == null) {
                accountId = UUID.randomUUID().toString();
                account = new JSONObject().put("clientId", callback.clientId()).put("subject", identity.subject());
                accounts.put(accountId, account);
            } else {
                account = accounts.getJSONObject(accountId);
                if (!ChatGptOAuthProtocol.equal(account.getString("subject"), identity.subject())) {
                    throw new ChatGptOAuthClient.OAuthFailure("oauth_account_mismatch");
                }
            }
            if (destroyed) return;
            if (!identity.email().isBlank()) account.put("email", identity.email());
            account.put("idToken", tokens.idToken());
            if (ChatGptOAuthProtocol.isPlanGranted(tokens.scope())) {
                updateSession(account, tokens);
                data.put("active", accountId);
                lastError = null;
            } else {
                clearTokens(data, accountId, account);
                account.put("idToken", tokens.idToken());
                lastError = "oauth_chatgpt_plan_permission_required";
            }
            writeStore(data);
        } catch (Exception failure) {
            lastError = safeError(failure);
            lastErrorStage = stage;
            if (current.accountId() == null && callback != null && ("oauth_invalid_grant".equals(lastError)
                || "oauth_network_error".equals(lastError) || "oauth_rate_limited".equals(lastError))) {
                // A fresh authorization can reuse this registration. Never replay the old code after an ambiguous exchange.
                newRegistrationRetryClientId = callback.clientId();
            }
        }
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
        return account != null && !account.optString("refreshToken").isBlank()
            && ChatGptOAuthProtocol.isPlanGranted(account.optString("scope"));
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
            output.put(new JSObject().put("id", accountId).put("email", account.optString("email"))
                .put("connected", connected(account)).put("planPermissionRequired", !connected(account) && account.has("idToken")));
        }
        JSObject result = new JSObject().put("profiles", output).put("pending", pending != null);
        if (pending != null) result.put("authorizationUrl", pending.authorizationUrl());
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
        if (pending != null) close(pending.listener());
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
