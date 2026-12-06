package io.github.yachiyoclaw.auth;

import java.io.IOException;
import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.Signature;
import java.security.spec.RSAPublicKeySpec;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import okhttp3.ResponseBody;
import org.json.JSONArray;
import org.json.JSONObject;

final class ChatGptOAuthClient {
    private static final MediaType FORM = MediaType.get("application/x-www-form-urlencoded");
    private static final int MAX_RESPONSE_BYTES = 256 * 1024;
    private static final long MAX_CHATGPT_TTL_SECONDS = 86_400L;
    private static final long MAX_CODEX_TTL_SECONDS = 30L * 86_400L;
    private static final long CLOCK_SKEW_SECONDS = 120L;
    private static final String OPENAI_AUTH_CLAIM = "https://api.openai.com/auth";
    private static final String OPENAI_PROFILE_CLAIM = "https://api.openai.com/profile";
    private static final Base64.Decoder URL_BASE64 = Base64.getUrlDecoder();
    private final OkHttpClient client = new OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(15, TimeUnit.SECONDS)
        .build();

    record Identity(String subject, String email, String chatgptAccountId, String planType) {
        Identity(String subject, String email) {
            this(subject, email, "", "");
        }
    }

    record AuthClaims(String chatgptAccountId, String planType, String email, long expSeconds) {
        static final AuthClaims EMPTY = new AuthClaims("", "", "", 0L);
    }

    record Tokens(String accessToken, String refreshToken, String idToken, String scope, long expiresAt) {
        static Tokens read(JSONObject data, long now, String existingScope) throws OAuthFailure {
            return read(data, now, existingScope, null, ChatGptOAuthProtocol.AuthMode.CHATGPT);
        }

        static Tokens read(JSONObject data, long now, String existingScope, String existingRefreshToken,
                           ChatGptOAuthProtocol.AuthMode mode) throws OAuthFailure {
            String access = getString(data, "access_token");
            String refresh = resolveRefreshToken(getString(data, "refresh_token"), existingRefreshToken);
            String id = getString(data, "id_token");
            String scope = getString(data, "scope");
            long seconds = data.optLong("expires_in", 0);
            if (scope.isBlank() && existingScope != null) scope = existingScope;

            if (mode == ChatGptOAuthProtocol.AuthMode.CODEX) {
                String tokenType = getString(data, "token_type");
                if (!tokenType.isBlank() && !"Bearer".equalsIgnoreCase(tokenType)) {
                    throw new OAuthFailure("oauth_invalid_token_response");
                }
                if (access.isBlank() || refresh.isBlank()) {
                    throw new OAuthFailure("oauth_invalid_token_response");
                }
                long jwtExp = seconds > 0 && seconds <= MAX_CODEX_TTL_SECONDS ? 0L : extractJwtClaims(access).expSeconds();
                long expiresAt = resolveCodexExpiresAt(now, seconds, jwtExp);
                String resolvedScope = scope.isBlank() ? ChatGptOAuthProtocol.CODEX_SCOPES : scope;
                return new Tokens(access, refresh, id, resolvedScope, expiresAt);
            }

            if ((!"Bearer".equalsIgnoreCase(getString(data, "token_type")) || access.isBlank()
                || refresh.isBlank() || seconds <= 0 || seconds > MAX_CHATGPT_TTL_SECONDS)
                && (existingScope != null || ChatGptOAuthProtocol.isPlanGranted(scope) || id.isBlank())) {
                throw new OAuthFailure("oauth_invalid_token_response");
            }
            return new Tokens(access, refresh, id, scope,
                now + Math.max(0, Math.min(seconds, MAX_CHATGPT_TTL_SECONDS)) * 1000L);
        }
    }

    static String resolveRefreshToken(String returned, String existing) {
        if (returned != null && !returned.isBlank()) return returned;
        return existing != null && !existing.isBlank() ? existing : "";
    }

    static long resolveCodexExpiresAt(long nowMs, long expiresInSeconds, long jwtExpSeconds) throws OAuthFailure {
        if (expiresInSeconds > 0 && expiresInSeconds <= MAX_CODEX_TTL_SECONDS) {
            return nowMs + expiresInSeconds * 1000L;
        }
        if (jwtExpSeconds > nowMs / 1000L) {
            return Math.min(jwtExpSeconds * 1000L, nowMs + MAX_CODEX_TTL_SECONDS * 1000L);
        }
        if (expiresInSeconds > MAX_CODEX_TTL_SECONDS) {
            return nowMs + MAX_CODEX_TTL_SECONDS * 1000L;
        }
        throw new OAuthFailure("oauth_invalid_token_response");
    }

    static final class OAuthFailure extends Exception {
        private final String code;

        OAuthFailure(String code) {
            super(code);
            this.code = code;
        }

        String code() { return code; }
    }

    Tokens exchange(ChatGptOAuthProtocol.Attempt attempt, ChatGptOAuthProtocol.Callback callback) throws Exception {
        if (attempt.mode() == ChatGptOAuthProtocol.AuthMode.CODEX) {
            return Tokens.read(post(ChatGptOAuthProtocol.CODEX_TOKEN, Map.of(
                "grant_type", "authorization_code",
                "client_id", ChatGptOAuthProtocol.CODEX_CLIENT_ID,
                "code", callback.code(),
                "code_verifier", attempt.verifier(),
                "redirect_uri", attempt.redirectUri()
            )), System.currentTimeMillis(), null, null, ChatGptOAuthProtocol.AuthMode.CODEX);
        }
        return Tokens.read(post(ChatGptOAuthProtocol.TOKEN, Map.of(
            "grant_type", "authorization_code", "client_id", callback.clientId(), "code", callback.code(),
            "code_verifier", attempt.verifier(), "redirect_uri", attempt.redirectUri(), "resource", ChatGptOAuthProtocol.RESOURCE
        )), System.currentTimeMillis(), null, null, ChatGptOAuthProtocol.AuthMode.CHATGPT);
    }

    Tokens refresh(String clientId, String refreshToken, String scope) throws Exception {
        return refresh(ChatGptOAuthProtocol.AuthMode.CHATGPT, clientId, refreshToken, scope);
    }

    Tokens refresh(ChatGptOAuthProtocol.AuthMode mode, String clientId, String refreshToken, String scope) throws Exception {
        if (mode == ChatGptOAuthProtocol.AuthMode.CODEX) {
            return Tokens.read(post(ChatGptOAuthProtocol.CODEX_TOKEN, Map.of(
                "grant_type", "refresh_token",
                "client_id", ChatGptOAuthProtocol.CODEX_CLIENT_ID,
                "refresh_token", refreshToken
            )), System.currentTimeMillis(), scope, refreshToken, ChatGptOAuthProtocol.AuthMode.CODEX);
        }
        return Tokens.read(post(ChatGptOAuthProtocol.TOKEN, Map.of(
            "grant_type", "refresh_token", "client_id", clientId, "refresh_token", refreshToken,
            "resource", ChatGptOAuthProtocol.RESOURCE
        )), System.currentTimeMillis(), scope, refreshToken, ChatGptOAuthProtocol.AuthMode.CHATGPT);
    }

    boolean revoke(String clientId, String refreshToken) {
        // Verify the discovered endpoint stays on the fixed issuer before transmitting the token.
        try {
            JSONObject metadata = request(new Request.Builder().url(ChatGptOAuthProtocol.DISCOVERY).get().build());
            if (!isValidIssuer(getString(metadata, "issuer"))) return false;
            String endpoint = getString(metadata, "revocation_endpoint");
            if (!issuerEndpoint(endpoint)) return false;
            Map<String, String> fields = Map.of("token", refreshToken, "token_type_hint", "refresh_token", "client_id", clientId);
            for (int attempt = 0; attempt < 2; attempt++) {
                try (Response response = client.newCall(formRequest(endpoint, fields)).execute()) {
                    if (response.code() == 200) return true;
                    if (response.code() < 500) return false;
                } catch (IOException retryable) {
                    // A transient transport failure can be retried once with the retained refresh token.
                }
                if (attempt == 0) Thread.sleep(350);
            }
        } catch (Exception ignored) {
            // The UI reports remote revocation as unconfirmed. The local session is still cleared.
        }
        return false;
    }

    Identity validateIdentity(String token, String clientId, String nonce) throws Exception {
        JSONObject keys = request(new Request.Builder().url(ChatGptOAuthProtocol.JWKS).get().build());
        return validateIdentity(token, keys.getJSONArray("keys"), clientId, nonce, System.currentTimeMillis() / 1000);
    }

    static Identity validateIdentity(String token, JSONArray keys, String clientId, String nonce, long now) throws Exception {
        if (token == null || token.length() > 65536) throw new OAuthFailure("oauth_unverified_account");
        String[] jwt = token.split("\\.", -1);
        if (jwt.length != 3) throw new OAuthFailure("oauth_unverified_account");
        JSONObject header = decodeJson(jwt[0]);
        String kid = getString(header, "kid");
        if (!"RS256".equals(getString(header, "alg")) || kid.isBlank()) throw new OAuthFailure("oauth_unverified_account");
        JSONObject key = null;
        for (int i = 0; i < keys.length(); i++) {
            JSONObject item = keys.optJSONObject(i);
            if (item == null) continue;
            String use = getString(item, "use");
            String alg = getString(item, "alg");
            if (kid.equals(getString(item, "kid")) && "RSA".equals(getString(item, "kty"))
                && (use.isEmpty() || "sig".equals(use)) && (alg.isEmpty() || "RS256".equals(alg))) {
                key = item;
                break;
            }
        }
        if (key == null) throw new OAuthFailure("oauth_unverified_account");
        BigInteger modulus = new BigInteger(1, URL_BASE64.decode(getString(key, "n")));
        BigInteger exponent = new BigInteger(1, URL_BASE64.decode(getString(key, "e")));
        if (modulus.bitLength() < 2048) throw new OAuthFailure("oauth_unverified_account");
        Signature signature = Signature.getInstance("SHA256withRSA");
        signature.initVerify(KeyFactory.getInstance("RSA").generatePublic(new RSAPublicKeySpec(modulus, exponent)));
        signature.update((jwt[0] + "." + jwt[1]).getBytes(StandardCharsets.US_ASCII));
        if (!signature.verify(URL_BASE64.decode(jwt[2]))) throw new OAuthFailure("oauth_unverified_account");

        JSONObject claims = decodeJson(jwt[1]);
        long issuedAt = claims.optLong("iat", 0);
        if (!isValidIssuer(getString(claims, "iss")) || !validAudience(claims, clientId)
            || !isValidTimeWindow(now, claims.optLong("exp", 0), claims.optLong("nbf", 0), issuedAt)
            || (nonce != null && !ChatGptOAuthProtocol.equal(nonce, getString(claims, "nonce")))) {
            throw new OAuthFailure("oauth_unverified_account");
        }
        String subject = getString(claims, "sub");
        if (subject.isBlank() || subject.length() > 512) throw new OAuthFailure("oauth_unverified_account");
        AuthClaims authClaims = extractClaimsFromPayload(claims);
        return new Identity(subject, authClaims.email(), authClaims.chatgptAccountId(), authClaims.planType());
    }

    static boolean isValidIssuer(String issuer) {
        return ChatGptOAuthProtocol.ISSUER.equals(issuer)
            || (ChatGptOAuthProtocol.ISSUER + "/").equals(issuer);
    }

    static boolean isValidTimeWindow(long nowSeconds, long exp, long nbf, long iat) {
        return exp > nowSeconds && nbf <= nowSeconds + CLOCK_SKEW_SECONDS
            && iat > 0 && iat <= nowSeconds + CLOCK_SKEW_SECONDS;
    }

    static String sanitizeChatGptAccountId(String raw) {
        return raw != null && raw.matches("[A-Za-z0-9._:-]{1,256}") ? raw : "";
    }

    static String sanitizePlanType(String raw) {
        return raw != null && !raw.isBlank() && raw.length() <= 64 ? raw.trim() : "";
    }

    static AuthClaims extractJwtClaims(String token) {
        if (token == null || token.isBlank() || token.length() > 65536) return AuthClaims.EMPTY;
        String[] jwt = token.split("\\.", -1);
        if (jwt.length != 3) return AuthClaims.EMPTY;
        try {
            return extractClaimsFromPayload(decodeJson(jwt[1]));
        } catch (Exception ignored) {
            return AuthClaims.EMPTY;
        }
    }

    private static AuthClaims extractClaimsFromPayload(JSONObject claims) {
        String email = getString(claims, "email");
        JSONObject profile = claims.optJSONObject(OPENAI_PROFILE_CLAIM);
        if (email.isBlank() && profile != null) {
            email = getString(profile, "email");
        }
        if (email.length() > 320) email = "";

        String chatgptAccountId = "";
        String planType = "";
        JSONObject auth = claims.optJSONObject(OPENAI_AUTH_CLAIM);
        if (auth != null) {
            chatgptAccountId = sanitizeChatGptAccountId(getString(auth, "chatgpt_account_id"));
            planType = sanitizePlanType(getString(auth, "chatgpt_plan_type"));
        }
        long exp = Math.max(0L, claims.optLong("exp", 0L));
        return new AuthClaims(chatgptAccountId, planType, email, exp);
    }

    private static boolean validAudience(JSONObject claims, String clientId) {
        String azp = getString(claims, "azp");
        if (!azp.isEmpty() && !clientId.equals(azp)) return false;
        Object audience = claims.opt("aud");
        if (audience instanceof String label) {
            return clientId.equals(label);
        }
        if (audience instanceof JSONArray labels) {
            for (int i = 0; i < labels.length(); i++) {
                if (clientId.equals(labels.optString(i))) return true;
            }
        }
        return false;
    }

    private static JSONObject decodeJson(String field) throws Exception {
        return new JSONObject(new String(URL_BASE64.decode(field), StandardCharsets.UTF_8));
    }

    static String getString(JSONObject data, String name) {
        Object value = data.opt(name);
        return value instanceof String text ? text : "";
    }

    static boolean issuerEndpoint(String endpoint) {
        try {
            URI uri = URI.create(endpoint);
            return "https".equals(uri.getScheme()) && "auth.openai.com".equals(uri.getHost())
                && uri.getPort() == -1 && uri.getUserInfo() == null && uri.getFragment() == null;
        } catch (IllegalArgumentException ignored) {
            return false;
        }
    }

    private static Request formRequest(String url, Map<String, String> data) {
        return new Request.Builder().url(url).post(RequestBody.create(ChatGptOAuthProtocol.form(data), FORM)).build();
    }

    private JSONObject post(String url, Map<String, String> data) throws Exception {
        return request(formRequest(url, data));
    }

    private JSONObject request(Request request) throws Exception {
        try (Response response = client.newCall(request).execute()) {
            ResponseBody body = response.body();
            int status = response.code();
            if (status != 200) {
                String errorBody = "";
                if (body != null && body.contentLength() <= MAX_RESPONSE_BYTES
                    && !body.source().request(MAX_RESPONSE_BYTES + 1L)) {
                    errorBody = body.string();
                }
                throw new OAuthFailure(responseErrorCode(status, errorBody));
            }
            if (body == null || body.contentLength() > MAX_RESPONSE_BYTES || body.source().request(MAX_RESPONSE_BYTES + 1L)) {
                throw new OAuthFailure("oauth_invalid_token_response");
            }
            try {
                return new JSONObject(body.string());
            } catch (org.json.JSONException invalidJson) {
                throw new OAuthFailure("oauth_invalid_token_response");
            }
        } catch (IOException ignored) {
            throw new OAuthFailure("oauth_network_error");
        }
    }

    static String responseErrorCode(int status, String body) {
        String upstream = "";
        try {
            JSONObject payload = new JSONObject(body);
            JSONObject detail = payload.optJSONObject("error");
            if (detail == null) {
                upstream = getString(payload, "error");
            } else {
                upstream = getString(detail, "code");
                if (upstream.isBlank()) upstream = getString(detail, "type");
            }
        } catch (org.json.JSONException ignored) {
            // Proxies can return HTML. Keep diagnostics limited to known codes and HTTP status.
        }
        return errorCodeFromUpstream(status, upstream);
    }

    static String errorCodeFromUpstream(int status, String upstream) {
        return switch (upstream == null ? "" : upstream) {
            case "invalid_grant", "invalid_client", "access_denied", "invalid_refresh_token", "token_expired",
                 "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused" -> "oauth_" + upstream;
            case "unauthorized_client" -> "oauth_invalid_client";
            case "unsupported_country_region_territory" -> "oauth_unsupported_region";
            default -> switch (status) {
                case 403 -> "oauth_upstream_forbidden";
                case 429 -> "oauth_rate_limited";
                default -> "oauth_upstream_unavailable";
            };
        };
    }
}
