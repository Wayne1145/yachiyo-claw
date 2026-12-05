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
    private static final Base64.Decoder URL_BASE64 = Base64.getUrlDecoder();
    private final OkHttpClient client = new OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(15, TimeUnit.SECONDS)
        .build();

    record Identity(String subject, String email) {}

    record Tokens(String accessToken, String refreshToken, String idToken, String scope, long expiresAt) {
        static Tokens read(JSONObject data, long now, String existingScope) throws OAuthFailure {
            String access = getString(data, "access_token");
            String refresh = getString(data, "refresh_token");
            String id = getString(data, "id_token");
            String scope = getString(data, "scope");
            long seconds = data.optLong("expires_in", 0);
            if (scope.isBlank() && existingScope != null) scope = existingScope;
            if ((!"Bearer".equalsIgnoreCase(getString(data, "token_type")) || access.isBlank()
                || refresh.isBlank() || seconds <= 0 || seconds > 86400)
                && (existingScope != null || ChatGptOAuthProtocol.isPlanGranted(scope) || id.isBlank())) {
                throw new OAuthFailure("oauth_invalid_token_response");
            }
            return new Tokens(access, refresh, id, scope, now + Math.max(0, Math.min(seconds, 86400)) * 1000);
        }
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
        return Tokens.read(post(ChatGptOAuthProtocol.TOKEN, Map.of(
            "grant_type", "authorization_code", "client_id", callback.clientId(), "code", callback.code(),
            "code_verifier", attempt.verifier(), "redirect_uri", attempt.redirectUri(), "resource", ChatGptOAuthProtocol.RESOURCE
        )), System.currentTimeMillis(), null);
    }

    Tokens refresh(String clientId, String refreshToken, String scope) throws Exception {
        return Tokens.read(post(ChatGptOAuthProtocol.TOKEN, Map.of(
            "grant_type", "refresh_token", "client_id", clientId, "refresh_token", refreshToken,
            "resource", ChatGptOAuthProtocol.RESOURCE
        )), System.currentTimeMillis(), scope);
    }

    boolean revoke(String clientId, String refreshToken) {
        // Verify the discovered endpoint stays on the fixed issuer before transmitting the token.
        try {
            JSONObject metadata = request(new Request.Builder().url(ChatGptOAuthProtocol.DISCOVERY).get().build());
            if (!ChatGptOAuthProtocol.ISSUER.equals(getString(metadata, "issuer"))) return false;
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
            if (item != null && kid.equals(getString(item, "kid")) && "RSA".equals(getString(item, "kty"))
                && "sig".equals(item.optString("use", "sig")) && "RS256".equals(item.optString("alg", "RS256"))) {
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
        if (!ChatGptOAuthProtocol.ISSUER.equals(getString(claims, "iss")) || !validAudience(claims, clientId)
            || claims.optLong("exp", 0) <= now || claims.optLong("nbf", 0) > now + 30
            || issuedAt <= 0 || issuedAt > now + 30
            || (nonce != null && !ChatGptOAuthProtocol.equal(nonce, getString(claims, "nonce")))) {
            throw new OAuthFailure("oauth_unverified_account");
        }
        String subject = getString(claims, "sub");
        if (subject.isBlank() || subject.length() > 512) throw new OAuthFailure("oauth_unverified_account");
        String email = getString(claims, "email");
        return new Identity(subject, email.length() <= 320 ? email : "");
    }

    private static boolean validAudience(JSONObject claims, String clientId) {
        Object audience = claims.opt("aud");
        if (audience instanceof String label) {
            return clientId.equals(label) && clientId.equals(claims.optString("azp", clientId));
        }
        if (audience instanceof JSONArray labels) {
            if (!clientId.equals(claims.optString("azp", clientId))) return false;
            if (labels.length() > 1 && !clientId.equals(getString(claims, "azp"))) return false;
            for (int i = 0; i < labels.length(); i++) if (clientId.equals(labels.optString(i))) return true;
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
            if (body == null || body.contentLength() > MAX_RESPONSE_BYTES || body.source().request(MAX_RESPONSE_BYTES + 1L)) {
                throw new OAuthFailure("oauth_invalid_token_response");
            }
            if (response.code() != 200) {
                throw new OAuthFailure(responseErrorCode(response.code(), body.string()));
            }
            return new JSONObject(body.string());
        } catch (IOException ignored) {
            throw new OAuthFailure("oauth_network_error");
        }
    }

    static String responseErrorCode(int status, String body) {
        String upstream = "";
        try {
            JSONObject payload = new JSONObject(body);
            JSONObject detail = payload.optJSONObject("error");
            upstream = detail == null ? getString(payload, "error") : getString(detail, "code");
        } catch (org.json.JSONException ignored) {
            // Proxies can return HTML. Keep diagnostics limited to known codes and HTTP status.
        }
        return switch (upstream) {
            case "invalid_grant", "invalid_client", "access_denied", "invalid_refresh_token", "token_expired",
                 "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused" -> "oauth_" + upstream;
            case "unsupported_country_region_territory" -> "oauth_unsupported_region";
            default -> switch (status) {
                case 403 -> "oauth_upstream_forbidden";
                case 429 -> "oauth_rate_limited";
                default -> "oauth_upstream_unavailable";
            };
        };
    }
}
