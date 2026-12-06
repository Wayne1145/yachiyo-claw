package io.github.yachiyoclaw.auth;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import io.github.yachiyoclaw.rustcore.RustCallResult;
import java.net.URI;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;

public final class ChatGptOAuthProtocolTest {
    @Test public void authorizationUsesS256AndCreatesAnIndependentAttempt() throws Exception {
        var attempt = new ChatGptOAuthProtocol.Attempt("http://127.0.0.1:1234/auth/callback", "state", "nonce",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", null);
        var uri = ChatGptOAuthProtocol.authorizationUri(attempt, "host-id", false);
        Map<String, String> values = ChatGptOAuthProtocol.query(uri.getRawQuery());
        assertEquals("auth.openai.com", uri.getHost());
        assertEquals("/api/accounts/authorize", uri.getPath());
        assertEquals("dynamic_agent_client", values.get("client_id"));
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", values.get("code_challenge"));
        assertEquals("S256", values.get("code_challenge_method"));
        assertEquals("https://api.openai.com/v1", values.get("resource"));
        assertEquals("state", values.get("state"));
        assertEquals("nonce", values.get("nonce"));
        assertTrue(values.get("scope").contains("chatgpt.tokens.use.direct"));
        assertFalse(values.containsKey("code_verifier"));
        var first = ChatGptOAuthProtocol.Attempt.create(1234, null);
        var second = ChatGptOAuthProtocol.Attempt.create(1234, null);
        assertNotEquals(first.state(), second.state());
        assertNotEquals(first.verifier(), first.nonce());
    }

    @Test public void callbackRequiresMatchingStateAndUnambiguousParameters() {
        var attempt = ChatGptOAuthProtocol.Attempt.create(1234, null);
        String valid = "/auth/callback?code=temporary%2Bcode&client_id=oaiapp_valid&state=" + attempt.state();
        var callback = ChatGptOAuthProtocol.parseCallback(valid, attempt);
        assertEquals("temporary+code", callback.code());
        assertEquals("oaiapp_valid", callback.clientId());
        assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parseCallback(valid + "&code=extra", attempt));
        assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parseCallback(valid.replace("/auth/callback", "/other"), attempt));
        assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parseCallback(valid + "#fragment", attempt));
        assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parseCallback(valid.replace(attempt.state(), "forged"), attempt));
        assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parseCallback(valid.replace("oaiapp_valid", "another-client"), attempt));
    }

    @Test public void repeatAuthorizationUsesTheSameRegisteredClient() throws Exception {
        var attempt = ChatGptOAuthProtocol.Attempt.create(1234, "oaiapp_saved");
        String valid = "/auth/callback?code=temporary&state=" + attempt.state();
        assertEquals("oaiapp_saved", ChatGptOAuthProtocol.parseCallback(valid, attempt).clientId());
        assertThrows(IllegalArgumentException.class,
            () -> ChatGptOAuthProtocol.parseCallback(valid + "&client_id=oaiapp_other", attempt));
        var denied = ChatGptOAuthProtocol.parseCallback("/auth/callback?error=access_denied&state=" + attempt.state(), attempt);
        assertTrue(denied.denied());
        assertNull(denied.code());
        Map<String, String> values = ChatGptOAuthProtocol.query(
            ChatGptOAuthProtocol.authorizationUri(attempt, "host-id", true).getRawQuery());
        assertEquals("oaiapp_saved", values.get("client_id"));
        assertEquals("consent", values.get("prompt"));
        assertFalse(values.containsKey("login_hint"));
        assertFalse(values.containsKey("id_token_hint"));
    }

    @Test public void pastedCallbackMustMatchThisAttemptsLoopbackAddressAndState() {
        var attempt = ChatGptOAuthProtocol.Attempt.create(1234, null);
        String query = "?state=" + attempt.state() + "&client_id=oaiapp_issued&code=temporary%2Bcode";
        String callback = attempt.redirectUri() + query;
        assertEquals("temporary+code", ChatGptOAuthProtocol.parsePastedCallback(" " + callback + "\n", attempt).code());
        for (String invalid : new String[] {
            callback.replace("1234", "1235"), callback.replace("http:", "https:"),
            callback.replace("127.0.0.1", "localhost"), callback.replace("127.0.0.1", "127.0.0.1@elsewhere.example"),
            callback.replace("auth/callback", "auth/%63allback"), callback + "#fragment", "/auth/callback" + query,
            callback.replace(attempt.state(), "forged"), callback + "&state=extra", "a".repeat(16385)
        }) {
            assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parsePastedCallback(invalid, attempt));
        }
    }

    @Test public void rejectedPasteHasAStableErrorCodeWithoutExposingTheCallback() {
        var attempt = ChatGptOAuthProtocol.Attempt.create(1234, null);
        var wrongState = assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parsePastedCallback(
            attempt.redirectUri() + "?state=wrong-state&code=fixture&client_id=oaiapp_fixture", attempt));
        assertEquals("oauth_callback_state_mismatch", YachiyoChatGptOAuthPlugin.pastedCallbackErrorCode(wrongState));

        var wrongAddress = assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parsePastedCallback(
            "http://localhost:1455/auth/callback?state=" + attempt.state(), attempt));
        assertEquals("oauth_callback_address_mismatch", YachiyoChatGptOAuthPlugin.pastedCallbackErrorCode(wrongAddress));
        assertEquals("oauth_invalid_callback", YachiyoChatGptOAuthPlugin.pastedCallbackErrorCode(
            new IllegalArgumentException("sensitive callback contents")));
    }

    @Test public void billingPermissionRequiresTheExactGrantedScope() {
        assertFalse(ChatGptOAuthProtocol.isPlanGranted("openid resource.invoke chatgpt.tokens.use.direct.excess"));
        assertTrue(ChatGptOAuthProtocol.isPlanGranted("openid chatgpt.tokens.use.direct offline_access"));
    }

    @Test public void codexAuthorizationMatchesDesktopCliParametersAndPkceS256() throws Exception {
        var attempt = new ChatGptOAuthProtocol.Attempt(
            ChatGptOAuthProtocol.AuthMode.CODEX,
            ChatGptOAuthProtocol.CODEX_REDIRECT_URI,
            "codex-state",
            null,
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
            ChatGptOAuthProtocol.CODEX_CLIENT_ID
        );
        var uri = ChatGptOAuthProtocol.authorizationUri(attempt, "ignored-host-id", true);
        Map<String, String> values = ChatGptOAuthProtocol.query(uri.getRawQuery());

        assertEquals("https", uri.getScheme());
        assertEquals("auth.openai.com", uri.getHost());
        assertEquals("/oauth/authorize", uri.getPath());
        assertEquals("code", values.get("response_type"));
        assertEquals("app_EMoamEEZ73f0CkXaXp7hrann", values.get("client_id"));
        assertEquals("http://localhost:1455/auth/callback", values.get("redirect_uri"));
        assertEquals("openid profile email offline_access", values.get("scope"));
        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", values.get("code_challenge"));
        assertEquals("S256", values.get("code_challenge_method"));
        assertEquals("true", values.get("id_token_add_organizations"));
        assertEquals("true", values.get("codex_cli_simplified_flow"));
        assertEquals("codex-state", values.get("state"));
        assertEquals("codex_cli_rs", values.get("originator"));
        assertFalse(values.containsKey("code_verifier"));
        assertFalse(values.containsKey("resource"));
        assertFalse(values.containsKey("ext_agent_host_id"));
        assertFalse(values.containsKey("agent_name_hint"));
        assertFalse(values.containsKey("nonce"));
        assertFalse(values.containsKey("prompt"));

        assertEquals("https://auth.openai.com/oauth/token",
            ChatGptOAuthProtocol.tokenEndpoint(ChatGptOAuthProtocol.AuthMode.CODEX));
        assertEquals("https://auth.openai.com/api/accounts/oauth/token",
            ChatGptOAuthProtocol.tokenEndpoint(ChatGptOAuthProtocol.AuthMode.CHATGPT));

        var first = ChatGptOAuthProtocol.Attempt.createCodex();
        var second = ChatGptOAuthProtocol.Attempt.createCodex();
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX, first.mode());
        assertEquals(ChatGptOAuthProtocol.CODEX_REDIRECT_URI, first.redirectUri());
        assertNull(first.nonce());
        assertNotEquals(first.state(), second.state());
        assertNotEquals(first.verifier(), second.verifier());
    }

    @Test public void codexCallbackAcceptsLoopbackAndPastedLocalhostOrIpv4WithMatchingState() {
        var attempt = ChatGptOAuthProtocol.Attempt.createCodex();
        String query = "?code=codex%2Bcode&scope=openid+profile+email+offline_access&state=" + attempt.state();

        var loopback = ChatGptOAuthProtocol.parseCallback("/auth/callback" + query, attempt);
        assertEquals("codex+code", loopback.code());
        assertEquals("app_EMoamEEZ73f0CkXaXp7hrann", loopback.clientId());
        assertFalse(loopback.denied());

        var pastedLocalhost = ChatGptOAuthProtocol.parsePastedCallback(
            "  http://localhost:1455/auth/callback" + query + "\n", attempt);
        assertEquals("codex+code", pastedLocalhost.code());
        assertEquals("app_EMoamEEZ73f0CkXaXp7hrann", pastedLocalhost.clientId());

        var pastedIpv4 = ChatGptOAuthProtocol.parsePastedCallback(
            "http://127.0.0.1:1455/auth/callback" + query, attempt);
        assertEquals("codex+code", pastedIpv4.code());

        var pastedIpv6 = ChatGptOAuthProtocol.parsePastedCallback(
            "http://[::1]:1455/auth/callback" + query, attempt);
        assertEquals("codex+code", pastedIpv6.code());

        // Resilient paste forms: wrapped newlines, benign trailing fragment, bare query, or relative callback path.
        var pastedWrapped = ChatGptOAuthProtocol.parsePastedCallback(
            "http://localhost:1455/auth/callback\n" + query + "#_=_", attempt);
        assertEquals("codex+code", pastedWrapped.code());

        var pastedBareQuery = ChatGptOAuthProtocol.parsePastedCallback(query, attempt);
        assertEquals("codex+code", pastedBareQuery.code());

        var pastedQueryNoQuestion = ChatGptOAuthProtocol.parsePastedCallback(query.substring(1), attempt);
        assertEquals("codex+code", pastedQueryNoQuestion.code());

        var pastedRelativePath = ChatGptOAuthProtocol.parsePastedCallback("/auth/callback" + query, attempt);
        assertEquals("codex+code", pastedRelativePath.code());

        var pastedScopeLeading = ChatGptOAuthProtocol.parsePastedCallback(
            "scope=openid+profile&code=codex%2Bcode&state=" + attempt.state(), attempt);
        assertEquals("codex+code", pastedScopeLeading.code());

        var pastedBareFragment = ChatGptOAuthProtocol.parsePastedCallback("#" + query.substring(1), attempt);
        assertEquals("codex+code", pastedBareFragment.code());

        var pastedUrlFragment = ChatGptOAuthProtocol.parsePastedCallback(
            "http://localhost:1455/auth/callback#" + query.substring(1), attempt);
        assertEquals("codex+code", pastedUrlFragment.code());

        var denied = ChatGptOAuthProtocol.parsePastedCallback(
            "http://localhost:1455/auth/callback?error=access_denied&state=" + attempt.state(), attempt);
        assertTrue(denied.denied());
        assertNull(denied.code());

        assertTrue(ChatGptOAuthProtocol.isAllowedLoopbackHost("localhost:1455", attempt, 1455));
        assertTrue(ChatGptOAuthProtocol.isAllowedLoopbackHost("LOCALHOST:1455", attempt, 1455));
        assertTrue(ChatGptOAuthProtocol.isAllowedLoopbackHost("127.0.0.1:1455", attempt, 1455));
        assertTrue(ChatGptOAuthProtocol.isAllowedLoopbackHost("[::1]:1455", attempt, 1455));
        assertFalse(ChatGptOAuthProtocol.isAllowedLoopbackHost("localhost:1456", attempt, 1455));
        assertFalse(ChatGptOAuthProtocol.isAllowedLoopbackHost("evil.example:1455", attempt, 1455));

        for (String invalid : new String[] {
            "",
            "http://localhost:1456/auth/callback" + query,
            "https://localhost:1455/auth/callback" + query,
            "http://localhost:1455/other" + query,
            "http://localhost:1455/auth/callback?code=x&state=wrong",
            "?code=x&state=wrong",
            "http://localhost:1455/auth/callback" + query + "&code=dup",
            "http://localhost:1455/auth/callback" + query + "&client_id=oaiapp_other",
            "http://localhost:1455@evil.example/auth/callback" + query,
            "http://localhost:1455/auth/callback?code=has space&state=" + attempt.state(),
        }) {
            assertThrows(IllegalArgumentException.class, () -> ChatGptOAuthProtocol.parsePastedCallback(invalid, attempt));
        }
    }

    @Test public void singleFlightRefreshDecisionSkipsRedundantRotationWhenAlreadyRefreshed() {
        long now = 1_700_000_000_000L;
        long freshExp = now + 3_600_000L;
        long skew = 60_000L;

        // Fresh token, no forceRefresh -> no refresh.
        assertFalse(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            false, "tok_2", null, freshExp, now, skew, false));
        // Expiring within skew -> must refresh even if recently refreshed.
        assertTrue(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            false, "tok_2", null, now + 30_000L, now, skew, true));
        // Blank token -> must refresh.
        assertTrue(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            false, "", null, freshExp, now, skew, true));
        // Concurrent 401 with stale token T1 after another call already rotated to T2 -> skip second refresh!
        assertFalse(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            true, "tok_2", "tok_1", freshExp, now, skew, false));
        // First 401 where stored token is still T1 -> must refresh!
        assertTrue(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            true, "tok_1", "tok_1", freshExp, now, skew, false));
        // Rapid duplicate forceRefresh without stale marker within coalesce window -> skip!
        assertFalse(YachiyoChatGptOAuthPlugin.shouldRefreshAccessToken(
            true, "tok_2", null, freshExp, now, skew, true));
    }

    @Test public void authModeResolutionAndCodexTokenHelpersEnforceBoundaries() throws Exception {
        assertEquals(ChatGptOAuthProtocol.AuthMode.CHATGPT,
            YachiyoChatGptOAuthPlugin.resolveStartMode(null, null, null));
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX,
            YachiyoChatGptOAuthPlugin.resolveStartMode("codex", null, null));
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX,
            YachiyoChatGptOAuthPlugin.resolveStartMode("chatgpt", ChatGptOAuthProtocol.AuthMode.CODEX, null));
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX,
            YachiyoChatGptOAuthPlugin.resolveStartMode(null, null, ChatGptOAuthProtocol.AuthMode.CODEX));

        var invalidMode = assertThrows(ChatGptOAuthClient.OAuthFailure.class,
            () -> YachiyoChatGptOAuthPlugin.resolveStartMode("unknown", null, null));
        assertEquals("oauth_invalid_auth_mode", invalidMode.code());

        var mismatchMode = assertThrows(ChatGptOAuthClient.OAuthFailure.class,
            () -> YachiyoChatGptOAuthPlugin.resolveStartMode("codex", null, ChatGptOAuthProtocol.AuthMode.CHATGPT));
        assertEquals("oauth_mode_mismatch", mismatchMode.code());

        long nowMs = 1_700_000_000_000L;
        // Codex tokens commonly have a 10-day TTL (864,000 seconds).
        assertEquals(nowMs + 864_000_000L, ChatGptOAuthClient.resolveCodexExpiresAt(nowMs, 864_000L, 0L));
        // Falls back to JWT exp when expires_in is omitted.
        assertEquals(1_700_003_600_000L, ChatGptOAuthClient.resolveCodexExpiresAt(nowMs, 0L, 1_700_003_600L));
        // Rejects missing/expired TTL.
        assertThrows(ChatGptOAuthClient.OAuthFailure.class,
            () -> ChatGptOAuthClient.resolveCodexExpiresAt(nowMs, 0L, 1_699_999_000L));

        // Retains previous refresh token when refresh endpoint omits rotation.
        assertEquals("rt-old", ChatGptOAuthClient.resolveRefreshToken("", "rt-old"));
        assertEquals("rt-new", ChatGptOAuthClient.resolveRefreshToken("rt-new", "rt-old"));

        assertTrue(ChatGptOAuthClient.isValidIssuer("https://auth.openai.com"));
        assertTrue(ChatGptOAuthClient.isValidIssuer("https://auth.openai.com/"));
        assertFalse(ChatGptOAuthClient.isValidIssuer("https://auth.openai.com.evil.example"));

        assertTrue(ChatGptOAuthClient.isValidTimeWindow(1000L, 2000L, 1050L, 1050L));
        assertFalse(ChatGptOAuthClient.isValidTimeWindow(1000L, 1000L, 900L, 900L));
        assertFalse(ChatGptOAuthClient.isValidTimeWindow(1000L, 2000L, 1200L, 900L));

        assertEquals("acct_1234-ab:cd", ChatGptOAuthClient.sanitizeChatGptAccountId("acct_1234-ab:cd"));
        assertEquals("", ChatGptOAuthClient.sanitizeChatGptAccountId("bad\r\nHeader: x"));
        assertEquals("plus", ChatGptOAuthClient.sanitizePlanType(" plus "));
        assertEquals("oauth_invalid_client", ChatGptOAuthClient.errorCodeFromUpstream(400, "unauthorized_client"));
        assertEquals("oauth_refresh_token_reused", ChatGptOAuthClient.errorCodeFromUpstream(401, "refresh_token_reused"));
        assertEquals("oauth_upstream_forbidden", ChatGptOAuthClient.errorCodeFromUpstream(403, ""));
        assertEquals("oauth_rate_limited", ChatGptOAuthClient.errorCodeFromUpstream(429, ""));
        assertEquals("oauth_upstream_unavailable", ChatGptOAuthClient.errorCodeFromUpstream(503, ""));
    }

    @Test public void rustCoreOAuthBridgeValidatorsAcceptMatchingCodexAttemptsAndRejectTamperedPayloads() throws Exception {
        String state = "rust-state-1234567890abcdef";
        String verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        String challenge = ChatGptOAuthProtocol.s256Challenge(verifier);
        String validAuthUrl = "https://auth.openai.com/oauth/authorize?response_type=code"
            + "&client_id=app_EMoamEEZ73f0CkXaXp7hrann"
            + "&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
            + "&code_challenge=" + challenge
            + "&code_challenge_method=S256"
            + "&state=" + state;

        var prepared = YachiyoChatGptOAuthPlugin.buildCodexAttemptFromRust(
            validAuthUrl, ChatGptOAuthProtocol.CODEX_REDIRECT_URI, state, verifier);
        assertTrue(prepared != null);
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX, prepared.attempt().mode());
        assertEquals(state, prepared.attempt().state());
        assertEquals(verifier, prepared.attempt().verifier());
        assertEquals(validAuthUrl, prepared.authorizationUrl());

        // Reject tampered host, mismatched state, or short verifier so Java fallback stays authoritative.
        assertNull(YachiyoChatGptOAuthPlugin.buildCodexAttemptFromRust(
            validAuthUrl.replace("auth.openai.com", "evil.example"),
            ChatGptOAuthProtocol.CODEX_REDIRECT_URI, state, verifier));
        assertNull(YachiyoChatGptOAuthPlugin.buildCodexAttemptFromRust(
            validAuthUrl, ChatGptOAuthProtocol.CODEX_REDIRECT_URI, "different-state-12345678", verifier));
        assertNull(YachiyoChatGptOAuthPlugin.buildCodexAttemptFromRust(
            validAuthUrl, ChatGptOAuthProtocol.CODEX_REDIRECT_URI, state, "short"));

        var parsed = YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            prepared.attempt(), false, "rust-code-1", state, ChatGptOAuthProtocol.CODEX_CLIENT_ID);
        assertTrue(parsed != null);
        assertEquals("rust-code-1", parsed.code());
        assertEquals(ChatGptOAuthProtocol.CODEX_CLIENT_ID, parsed.clientId());
        assertFalse(parsed.denied());

        var denied = YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            prepared.attempt(), true, "", state, "");
        assertTrue(denied != null && denied.denied());

        assertNull(YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            prepared.attempt(), false, "rust-code-1", "wrong-state", ChatGptOAuthProtocol.CODEX_CLIENT_ID));
        assertNull(YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            prepared.attempt(), false, "rust-code-1", state, "oaiapp_wrong_client"));

        var officialAttempt = ChatGptOAuthProtocol.Attempt.create(4321, null);
        var officialParsed = YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            officialAttempt, false, "official-code", officialAttempt.state(), "oaiapp_valid123");
        assertTrue(officialParsed != null);
        assertEquals("oaiapp_valid123", officialParsed.clientId());
        assertNull(YachiyoChatGptOAuthPlugin.validateRustParsedCallback(
            officialAttempt, false, "official-code", officialAttempt.state(), "invalid_client"));
    }

    @Test public void rustCoreCodexPrepareDelegationAndFallbackMaintainParity() throws Exception {
        String state = "rust-prepare-state-0123456789abcdef";
        String verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        String challenge = ChatGptOAuthProtocol.s256Challenge(verifier);
        String authorizeUrl = "https://auth.openai.com/oauth/authorize?response_type=code"
            + "&client_id=app_EMoamEEZ73f0CkXaXp7hrann"
            + "&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback"
            + "&scope=openid+profile+email+offline_access"
            + "&code_challenge=" + challenge
            + "&code_challenge_method=S256"
            + "&id_token_add_organizations=true"
            + "&codex_cli_simplified_flow=true"
            + "&state=" + state
            + "&originator=codex_cli_rs";

        String rustPayload = "{\"mode\":\"codex\""
            + ",\"authorizeUrl\":\"" + authorizeUrl + "\""
            + ",\"redirectUri\":\"http://localhost:1455/auth/callback\""
            + ",\"state\":\"" + state + "\""
            + ",\"verifier\":\"" + verifier + "\""
            + ",\"challenge\":\"" + challenge + "\""
            + ",\"issuedClientId\":\"app_EMoamEEZ73f0CkXaXp7hrann\""
            + ",\"tokenEndpoint\":\"https://auth.openai.com/oauth/token\"}";

        AtomicReference<String> capturedRequest = new AtomicReference<>();
        var delegated = YachiyoChatGptOAuthPlugin.prepareCodexAttemptOrFallback(req -> {
            capturedRequest.set(req);
            return new RustCallResult(true, rustPayload, null, null, false);
        });

        assertEquals("{\"mode\":\"codex\"}", capturedRequest.get());
        assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX, delegated.attempt().mode());
        assertEquals(ChatGptOAuthProtocol.CODEX_REDIRECT_URI, delegated.attempt().redirectUri());
        assertEquals(state, delegated.attempt().state());
        assertEquals(verifier, delegated.attempt().verifier());
        assertEquals(ChatGptOAuthProtocol.CODEX_CLIENT_ID, delegated.attempt().issuedClientId());
        assertEquals(authorizeUrl, delegated.authorizationUrl());

        // Unavailable (.so absent), Rust error envelope, exception, malformed JSON, and tampered URL
        // must all seamlessly fall back to ChatGptOAuthProtocol with identical PKCE S256 invariants.
        YachiyoChatGptOAuthPlugin.RustOAuthCall[] fallbackCases = new YachiyoChatGptOAuthPlugin.RustOAuthCall[] {
            null,
            req -> new RustCallResult(false, null, "unavailable", "missing .so", false),
            req -> { throw new RuntimeException("jni_bridge_error"); },
            req -> new RustCallResult(true, "{malformed", null, null, false),
            req -> new RustCallResult(true, rustPayload.replace("auth.openai.com", "evil.example"), null, null, false),
        };
        for (YachiyoChatGptOAuthPlugin.RustOAuthCall call : fallbackCases) {
            var fallback = YachiyoChatGptOAuthPlugin.prepareCodexAttemptOrFallback(call);
            assertNotNull(fallback);
            assertEquals(ChatGptOAuthProtocol.AuthMode.CODEX, fallback.attempt().mode());
            assertEquals(ChatGptOAuthProtocol.CODEX_REDIRECT_URI, fallback.attempt().redirectUri());
            assertEquals(ChatGptOAuthProtocol.CODEX_CLIENT_ID, fallback.attempt().issuedClientId());
            URI uri = URI.create(fallback.authorizationUrl());
            Map<String, String> params = ChatGptOAuthProtocol.query(uri.getRawQuery());
            assertEquals("https", uri.getScheme());
            assertEquals("auth.openai.com", uri.getHost());
            assertEquals("/oauth/authorize", uri.getPath());
            assertEquals("code", params.get("response_type"));
            assertEquals(ChatGptOAuthProtocol.CODEX_CLIENT_ID, params.get("client_id"));
            assertEquals("S256", params.get("code_challenge_method"));
            assertEquals("codex_cli_rs", params.get("originator"));
            assertEquals(fallback.attempt().state(), params.get("state"));
            assertEquals(ChatGptOAuthProtocol.s256Challenge(fallback.attempt().verifier()), params.get("code_challenge"));
        }
    }

    @Test public void rustCoreCallbackParsingDelegatesPastedAndLoopbackWithFallbackParity() throws Exception {
        var codexAttempt = ChatGptOAuthProtocol.Attempt.createCodex();
        String pastedInput = "http://localhost:1455/auth/callback\n?code=rust%2Bcode&state=" + codexAttempt.state() + "#_=_";
        AtomicReference<String> capturedPastedReq = new AtomicReference<>();

        var rustParsed = YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(
            req -> {
                capturedPastedReq.set(req);
                return new RustCallResult(
                    true,
                    "{\"code\":\"rust+code\",\"state\":\"" + codexAttempt.state()
                        + "\",\"clientId\":\"app_EMoamEEZ73f0CkXaXp7hrann\",\"denied\":false}",
                    null,
                    null,
                    false
                );
            },
            pastedInput,
            codexAttempt
        );
        var javaFallback = YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(null, pastedInput, codexAttempt);
        assertEquals(javaFallback, rustParsed);

        Map<String, Object> reqFields = YachiyoChatGptOAuthPlugin.parseRustJsonObject(capturedPastedReq.get());
        assertNotNull(reqFields);
        assertEquals("codex", reqFields.get("mode"));
        assertEquals(pastedInput, reqFields.get("input"));
        assertEquals(codexAttempt.redirectUri(), reqFields.get("expectedRedirectUri"));
        assertEquals(codexAttempt.state(), reqFields.get("expectedState"));
        assertEquals(Boolean.TRUE, reqFields.get("pasted"));

        // Explicit JSON null for clientId on repeat ChatGPT auth must NOT coerce to literal "null".
        var repeatAttempt = ChatGptOAuthProtocol.Attempt.create(4321, "oaiapp_saved");
        var repeatParsed = YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(
            req -> new RustCallResult(
                true,
                "{\"code\":\"repeat-code\",\"state\":\"" + repeatAttempt.state()
                    + "\",\"clientId\":null,\"denied\":false}",
                null,
                null,
                false
            ),
            repeatAttempt.redirectUri() + "?code=repeat-code&state=" + repeatAttempt.state(),
            repeatAttempt
        );
        assertEquals("repeat-code", repeatParsed.code());
        assertEquals("oaiapp_saved", repeatParsed.clientId());
        assertFalse(repeatParsed.denied());

        // Denied callback delegated through RustCore.
        var rustDenied = YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(
            req -> new RustCallResult(
                true,
                "{\"state\":\"" + codexAttempt.state() + "\",\"denied\":true,\"error\":\"access_denied\"}",
                null,
                null,
                false
            ),
            "http://localhost:1455/auth/callback?error=access_denied&state=" + codexAttempt.state(),
            codexAttempt
        );
        assertTrue(rustDenied.denied());
        assertNull(rustDenied.code());

        // Rust failure / unavailable falls back to Java parser with identical valid & error behavior.
        var fallbackAfterRustError = YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(
            req -> new RustCallResult(false, null, "unavailable", "no .so", false),
            pastedInput,
            codexAttempt
        );
        assertEquals(javaFallback, fallbackAfterRustError);

        var badStateFailure = assertThrows(ChatGptOAuthClient.OAuthFailure.class,
            () -> YachiyoChatGptOAuthPlugin.parsePastedCallbackOrFallback(
                req -> new RustCallResult(false, null, "auth_error", "oauth_callback_state_mismatch", false),
                "http://localhost:1455/auth/callback?code=x&state=wrong-state",
                codexAttempt
            ));
        assertEquals("oauth_callback_state_mismatch", badStateFailure.code());

        // Loopback callback delegation sets pasted=false and rejects path/fragment tampering even if stubbed ok.
        String loopbackTarget = "/auth/callback?code=loop%2Bcode&state=" + codexAttempt.state();
        AtomicReference<String> capturedLoopbackReq = new AtomicReference<>();
        var rustLoopback = YachiyoChatGptOAuthPlugin.parseLoopbackCallbackOrFallback(
            req -> {
                capturedLoopbackReq.set(req);
                return new RustCallResult(
                    true,
                    "{\"code\":\"loop+code\",\"state\":\"" + codexAttempt.state()
                        + "\",\"clientId\":\"app_EMoamEEZ73f0CkXaXp7hrann\",\"denied\":false}",
                    null,
                    null,
                    false
                );
            },
            loopbackTarget,
            codexAttempt
        );
        var javaLoopback = YachiyoChatGptOAuthPlugin.parseLoopbackCallbackOrFallback(null, loopbackTarget, codexAttempt);
        assertEquals(javaLoopback, rustLoopback);
        Map<String, Object> loopbackReqFields = YachiyoChatGptOAuthPlugin.parseRustJsonObject(capturedLoopbackReq.get());
        assertNotNull(loopbackReqFields);
        assertEquals(Boolean.FALSE, loopbackReqFields.get("pasted"));

        assertThrows(IllegalArgumentException.class,
            () -> YachiyoChatGptOAuthPlugin.parseLoopbackCallbackOrFallback(
                req -> new RustCallResult(
                    true,
                    "{\"code\":\"forged\",\"state\":\"" + codexAttempt.state() + "\",\"denied\":false}",
                    null,
                    null,
                    false
                ),
                "/other?code=forged&state=" + codexAttempt.state(),
                codexAttempt
            ));
    }
}
