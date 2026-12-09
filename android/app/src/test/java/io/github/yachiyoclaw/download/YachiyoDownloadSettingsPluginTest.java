package io.github.yachiyoclaw.download;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.SocketAddress;
import java.net.URI;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class YachiyoDownloadSettingsPluginTest {
    @Test
    public void parsesCloudflareCountryWithoutAcceptingArbitraryValues() {
        assertEquals("CN", YachiyoDownloadSettingsPlugin.parseTraceCountry("fl=1\nloc=cn\ntls=TLSv1.3\n"));
        assertEquals("US", YachiyoDownloadSettingsPlugin.parseTraceCountry("loc=US\n"));
        assertEquals("", YachiyoDownloadSettingsPlugin.parseTraceCountry("loc=CHN\n"));
        assertEquals("", YachiyoDownloadSettingsPlugin.parseTraceCountry("ip=127.0.0.1\n"));
    }

    @Test
    public void rewritesOnlyPinnedAlpineOriginWhenMirrorIsEnabled() {
        String official = "https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/rootfs.tar.gz";
        assertEquals(
            "https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/releases/aarch64/rootfs.tar.gz",
            YachiyoDownloadSettingsPlugin.mirrorAlpineUrl(true, official)
        );
        assertEquals(official, YachiyoDownloadSettingsPlugin.mirrorAlpineUrl(false, official));
        assertEquals(
            "https://example.com/rootfs.tar.gz",
            YachiyoDownloadSettingsPlugin.mirrorAlpineUrl(true, "https://example.com/rootfs.tar.gz")
        );
    }

    @Test
    public void exposesThePinnedOfficialAndroidToolchainFallback() {
        assertEquals(
            "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip",
            YachiyoDownloadSettingsPlugin.officialAndroidCommandlineToolsUrl()
        );
    }

    @Test
    public void validatesAndParsesHttpAndSocks5ProxySettingsWithoutSynchronousDns() {
        assertTrue(YachiyoDownloadSettingsPlugin.isValidProxy("http://127.0.0.1:7890"));
        assertFalse(YachiyoDownloadSettingsPlugin.isValidProxy("https://proxy.example.com:8443"));
        assertNull(YachiyoDownloadSettingsPlugin.parseExplicitProxy("https://proxy.example.com:8443"));
        assertTrue(YachiyoDownloadSettingsPlugin.isValidProxy("socks5://127.0.0.1:7891"));
        assertTrue(YachiyoDownloadSettingsPlugin.isValidProxy("socks://127.0.0.1:1080"));
        assertFalse(YachiyoDownloadSettingsPlugin.isValidProxy("ftp://127.0.0.1:21"));
        assertFalse(YachiyoDownloadSettingsPlugin.isValidProxy("http://user:pass@127.0.0.1:7890"));
        assertFalse(YachiyoDownloadSettingsPlugin.isValidProxy("socks5://127.0.0.1:99999"));

        Proxy socks = YachiyoDownloadSettingsPlugin.parseExplicitProxy("socks5://127.0.0.1:7891");
        assertNotNull(socks);
        assertEquals(Proxy.Type.SOCKS, socks.type());
        assertEquals(7891, ((InetSocketAddress) socks.address()).getPort());
        assertTrue(((InetSocketAddress) socks.address()).isUnresolved());

        Proxy http = YachiyoDownloadSettingsPlugin.parseExplicitProxy("http://proxy.example.com:7890");
        assertNotNull(http);
        assertEquals(Proxy.Type.HTTP, http.type());
        assertEquals(7890, ((InetSocketAddress) http.address()).getPort());
        assertTrue(((InetSocketAddress) http.address()).isUnresolved());
    }

    @Test
    public void doesNotLockNonCnRegionInitializationWhenVpnOrProxyIsActive() {
        assertFalse(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("JP", true));
        assertFalse(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("US", true));
        assertTrue(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("CN", true));
        assertTrue(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("US", false));
        assertTrue(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("CN", false));
        assertFalse(YachiyoDownloadSettingsPlugin.shouldPersistRegionInitialization("", false));
    }

    @Test
    public void inheritsSystemProxySelectorAndConnectivityProxyWithExclusionList() throws Exception {
        URI github = new URI("https://github.com/Wayne1145/yachiyo-claw/releases/latest");
        Proxy selectorProxy = new Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("127.0.0.1", 7890));
        ProxySelector fakeSelector = new ProxySelector() {
            @Override public List<Proxy> select(URI uri) { return Collections.singletonList(selectorProxy); }
            @Override public void connectFailed(URI uri, SocketAddress sa, IOException ioe) {}
        };
        ProxySelector directSelector = new ProxySelector() {
            @Override public List<Proxy> select(URI uri) { return Collections.singletonList(Proxy.NO_PROXY); }
            @Override public void connectFailed(URI uri, SocketAddress sa, IOException ioe) {}
        };

        // 1. Custom app proxy takes priority over system selector/ConnectivityManager.
        Proxy explicit = YachiyoDownloadSettingsPlugin.resolveProxy(
            "socks5://127.0.0.1:7891", "10.0.0.2", 8080, null, fakeSelector, github
        );
        assertNotNull(explicit);
        assertEquals(Proxy.Type.SOCKS, explicit.type());
        assertEquals(7891, ((InetSocketAddress) explicit.address()).getPort());
        assertTrue(((InetSocketAddress) explicit.address()).isUnresolved());

        // 2. When no custom app proxy is set, inherits JVM/Android ProxySelector.
        Proxy fromSelector = YachiyoDownloadSettingsPlugin.resolveProxy(
            "", "10.0.0.2", 8080, null, fakeSelector, github
        );
        assertEquals(selectorProxy, fromSelector);

        // 3. When ProxySelector returns DIRECT, falls back to ConnectivityManager.getDefaultProxy().
        Proxy fromSystem = YachiyoDownloadSettingsPlugin.resolveProxy(
            "", "192.168.50.2", 7890, new String[] { "*.local", "localhost" }, directSelector, github
        );
        assertNotNull(fromSystem);
        assertEquals(Proxy.Type.HTTP, fromSystem.type());
        assertEquals(7890, ((InetSocketAddress) fromSystem.address()).getPort());
        assertTrue(((InetSocketAddress) fromSystem.address()).isUnresolved());

        // 4. Exclusion list bypasses system proxy cleanly.
        assertNull(YachiyoDownloadSettingsPlugin.resolveProxy(
            "", "192.168.50.2", 7890, new String[] { "*.github.com", "github.com" }, directSelector, github
        ));
    }
}
