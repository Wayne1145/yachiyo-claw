package io.github.yachiyoclaw.auth;

import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.io.UnsupportedEncodingException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

/** Parameters for OpenAI's public client and Codex desktop/CLI OAuth flows. */
final class ChatGptOAuthProtocol {
    static final String ISSUER = "https://auth.openai.com";
    static final String AUTHORIZATION = ISSUER + "/api/accounts/authorize";
    static final String TOKEN = ISSUER + "/api/accounts/oauth/token";
    static final String CODEX_AUTHORIZATION = ISSUER + "/oauth/authorize";
    static final String CODEX_TOKEN = ISSUER + "/oauth/token";
    static final String DISCOVERY = ISSUER + "/.well-known/openid-configuration";
    static final String JWKS = ISSUER + "/.well-known/jwks.json";
    static final String RESOURCE = "https://api.openai.com/v1";
    static final String CALLBACK_PATH = "/auth/callback";
    static final String INITIAL_CLIENT_ID = "dynamic_agent_client";
    static final String PLAN_SCOPE = "chatgpt.tokens.use.direct";
    static final String CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
    static final int CODEX_CALLBACK_PORT = 1455;
    static final String CODEX_REDIRECT_URI = "http://localhost:" + CODEX_CALLBACK_PORT + CALLBACK_PATH;
    static final String CODEX_SCOPES = "openid profile email offline_access";
    static final String CODEX_ORIGINATOR = "codex_cli_rs";
    private static final String SCOPES = "openid profile email offline_access resource.invoke " + PLAN_SCOPE;
    private static final SecureRandom RANDOM = new SecureRandom();

    enum AuthMode {
        CHATGPT("chatgpt"),
        CODEX("codex");

        final String id;

        AuthMode(String id) {
            this.id = id;
        }

        static AuthMode parse(String value) {
            if (value == null || value.isBlank() || "chatgpt".equals(value)) return CHATGPT;
            if ("codex".equals(value)) return CODEX;
            throw new IllegalArgumentException("invalid_auth_mode");
        }
    }

    record Attempt(AuthMode mode, String redirectUri, String state, String nonce, String verifier, String issuedClientId) {
        Attempt(String redirectUri, String state, String nonce, String verifier, String issuedClientId) {
            this(AuthMode.CHATGPT, redirectUri, state, nonce, verifier, issuedClientId);
        }

        static Attempt create(int port, String issuedClientId) {
            return new Attempt(AuthMode.CHATGPT, "http://127.0.0.1:" + port + CALLBACK_PATH,
                random(), random(), random(), issuedClientId);
        }

        static Attempt createCodex() {
            return new Attempt(AuthMode.CODEX, CODEX_REDIRECT_URI,
                random(), null, random(), CODEX_CLIENT_ID);
        }
    }

    record Callback(String code, String clientId, boolean denied) {}

    static URI authorizationUri(Attempt attempt, String hostId, boolean requestConsent) throws Exception {
        Map<String, String> values = new LinkedHashMap<>();
        if (attempt.mode() == AuthMode.CODEX) {
            values.put("response_type", "code");
            values.put("client_id", CODEX_CLIENT_ID);
            values.put("redirect_uri", attempt.redirectUri());
            values.put("scope", CODEX_SCOPES);
            values.put("code_challenge", s256Challenge(attempt.verifier()));
            values.put("code_challenge_method", "S256");
            values.put("id_token_add_organizations", "true");
            values.put("codex_cli_simplified_flow", "true");
            values.put("state", attempt.state());
            values.put("originator", CODEX_ORIGINATOR);
            return URI.create(CODEX_AUTHORIZATION + "?" + form(values));
        }

        boolean first = attempt.issuedClientId() == null;
        values.put("client_id", first ? INITIAL_CLIENT_ID : attempt.issuedClientId());
        values.put("ext_agent_host_id", hostId);
        if (first) {
            values.put("agent_name_hint", "Yachiyo Claw");
        }
        // A copied link can leave the device. Omit identity hints and retained tokens.
        if (requestConsent) values.put("prompt", "consent");
        values.put("response_type", "code");
        values.put("redirect_uri", attempt.redirectUri());
        values.put("scope", SCOPES);
        values.put("resource", RESOURCE);
        values.put("state", attempt.state());
        values.put("nonce", attempt.nonce());
        values.put("code_challenge_method", "S256");
        values.put("code_challenge", s256Challenge(attempt.verifier()));
        return URI.create(AUTHORIZATION + "?" + form(values));
    }

    static String tokenEndpoint(AuthMode mode) {
        return mode == AuthMode.CODEX ? CODEX_TOKEN : TOKEN;
    }

    static boolean isAllowedLoopbackHost(String host, Attempt attempt, int boundPort) {
        if (host == null || host.isBlank()) return false;
        if (attempt.mode() == AuthMode.CODEX) {
            return ("localhost:" + CODEX_CALLBACK_PORT).equalsIgnoreCase(host)
                || ("127.0.0.1:" + CODEX_CALLBACK_PORT).equals(host)
                || ("[::1]:" + CODEX_CALLBACK_PORT).equals(host);
        }
        return ("127.0.0.1:" + boundPort).equals(host);
    }

    static Callback parseCallback(String target, Attempt attempt) {
        URI uri = URI.create(target);
        if (uri.isAbsolute() || uri.getAuthority() != null || uri.getFragment() != null || !CALLBACK_PATH.equals(uri.getRawPath())) {
            throw new IllegalArgumentException("unexpected_callback_path");
        }
        return parseCallbackQuery(uri.getRawQuery(), attempt);
    }

    static Callback parsePastedCallback(String pasted, Attempt attempt) {
        if (pasted == null || pasted.length() > 16384) throw new IllegalArgumentException("invalid_callback_address");
        String trimmed = pasted.trim();
        if (trimmed.isEmpty()) throw new IllegalArgumentException("invalid_callback_address");
        if (attempt.mode() == AuthMode.CODEX) {
            return parseCodexPastedCallback(trimmed, attempt);
        }
        URI uri = URI.create(trimmed);
        URI expected = URI.create(attempt.redirectUri());
        if (!expected.getScheme().equals(uri.getScheme()) || !expected.getRawAuthority().equals(uri.getRawAuthority())
            || !expected.getRawPath().equals(uri.getRawPath()) || uri.getRawFragment() != null) {
            throw new IllegalArgumentException("unexpected_callback_address");
        }
        return parseCallbackQuery(uri.getRawQuery(), attempt);
    }

    private static Callback parseCodexPastedCallback(String trimmed, Attempt attempt) {
        // Messaging apps and mobile browsers can wrap long OAuth URLs across lines.
        String compact = trimmed.replace("\r", "").replace("\n", "");
        if (compact.isEmpty() || containsSpaceOrControl(compact)) {
            throw new IllegalArgumentException("invalid_callback_address");
        }
        // Accept bare query strings (e.g. "?code=...&state=..." or "code=...&state=..."),
        // fragment payloads ("#code=...&state=..."), and relative "/auth/callback?..." pastes;
        // constant-time 256-bit state validation still applies.
        if (compact.startsWith("?")) {
            return parseCallbackQuery(stripFragment(compact.substring(1)), attempt);
        }
        if (compact.startsWith("#")) {
            return parseCallbackQuery(compact.substring(1), attempt);
        }
        if (compact.startsWith(CALLBACK_PATH + "?")) {
            return parseCallbackQuery(stripFragment(compact.substring(CALLBACK_PATH.length() + 1)), attempt);
        }
        if (!compact.contains("://") && (compact.startsWith("code=") || compact.startsWith("state=")
            || compact.startsWith("error=") || compact.startsWith("scope="))) {
            return parseCallbackQuery(stripFragment(compact), attempt);
        }
        URI uri = URI.create(compact);
        if (!"http".equals(uri.getScheme()) || uri.getRawUserInfo() != null
            || !isAllowedLoopbackHost(uri.getRawAuthority(), attempt, CODEX_CALLBACK_PORT)
            || !CALLBACK_PATH.equals(uri.getRawPath())) {
            throw new IllegalArgumentException("unexpected_callback_address");
        }
        String rawQuery = uri.getRawQuery();
        if (rawQuery == null || rawQuery.isBlank()) {
            String rawFragment = uri.getRawFragment();
            if (rawFragment != null && (rawFragment.contains("code=") || rawFragment.contains("state=")
                || rawFragment.contains("error="))) {
                rawQuery = rawFragment;
            }
        }
        return parseCallbackQuery(rawQuery, attempt);
    }

    private static String stripFragment(String raw) {
        int hash = raw.indexOf('#');
        return hash >= 0 ? raw.substring(0, hash) : raw;
    }

    private static boolean containsSpaceOrControl(String value) {
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch <= 32 || ch == 127) return true;
        }
        return false;
    }

    private static Callback parseCallbackQuery(String rawQuery, Attempt attempt) {
        Map<String, String> values = query(rawQuery);
        if (!equal(values.get("state"), attempt.state())) throw new IllegalArgumentException("invalid_callback_state");
        if (values.containsKey("error")) return new Callback(null, null, true);
        String clientId = values.get("client_id");
        if (attempt.mode() == AuthMode.CODEX) {
            if (clientId != null && !equal(clientId, CODEX_CLIENT_ID)) {
                throw new IllegalArgumentException("wrong_client_id");
            }
            clientId = CODEX_CLIENT_ID;
        } else {
            if (attempt.issuedClientId() != null) {
                if (clientId != null && !equal(clientId, attempt.issuedClientId())) {
                    throw new IllegalArgumentException("wrong_client_id");
                }
                clientId = attempt.issuedClientId();
            }
            if (clientId == null || !clientId.matches("oaiapp_[A-Za-z0-9_-]{1,256}")) {
                throw new IllegalArgumentException("invalid_issued_client");
            }
        }
        String code = values.get("code");
        if (code == null || code.isBlank() || code.length() > 8192) throw new IllegalArgumentException("invalid_code");
        return new Callback(code, clientId, false);
    }

    static String s256Challenge(String verifier) throws Exception {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(
            MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
    }

    static Map<String, String> query(String raw) {
        Map<String, String> values = new LinkedHashMap<>();
        if (raw == null || raw.isBlank()) return values;
        for (String part : raw.split("&")) {
            String[] fields = part.split("=", 2);
            String key = decode(fields[0]);
            String value = fields.length == 2 ? decode(fields[1]) : "";
            if (values.putIfAbsent(key, value) != null) throw new IllegalArgumentException("duplicate_query_parameter");
        }
        return values;
    }

    static String form(Map<String, String> values) {
        StringBuilder result = new StringBuilder();
        for (Map.Entry<String, String> value : values.entrySet()) {
            if (result.length() > 0) result.append('&');
            result.append(encode(value.getKey()));
            result.append('=').append(encode(value.getValue()));
        }
        return result.toString();
    }

    static boolean equal(String left, String right) {
        return left != null && right != null && MessageDigest.isEqual(left.getBytes(StandardCharsets.UTF_8), right.getBytes(StandardCharsets.UTF_8));
    }

    static boolean isPlanGranted(String scope) {
        for (String item : scope.split("\\s+")) {
            if (PLAN_SCOPE.equals(item)) return true;
        }
        return false;
    }

    private static String encode(String value) {
        try { return URLEncoder.encode(value, "UTF-8"); }
        catch (UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }

    private static String decode(String value) {
        try { return URLDecoder.decode(value, "UTF-8"); }
        catch (UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }

    private static String random() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private ChatGptOAuthProtocol() {}
}
