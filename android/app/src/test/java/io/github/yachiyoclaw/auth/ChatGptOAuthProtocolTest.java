package io.github.yachiyoclaw.auth;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.util.Map;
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
}
