package io.github.yachiyoclaw.download;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.net.InetAddress;
import java.util.List;
import org.junit.Test;

public final class GenericDownloadWorkerTest {
    @Test public void nativeRetryIsTiedToCanonicalOriginAndPinnedPayload() {
        String canonical = "https://cdimage.ubuntu.com/test.tgz";
        assertTrue(GenericDownloadCoordinator.sameArtifact(canonical, canonical, 1000, 1000, "abc", "abc"));
        assertFalse(GenericDownloadCoordinator.sameArtifact(canonical, "https://different.example/test.tgz", 1000, 1000, "abc", "abc"));
        assertFalse(GenericDownloadCoordinator.sameArtifact(canonical, canonical, 1000, 2000, "abc", "abc"));
        assertFalse(GenericDownloadCoordinator.sameArtifact(canonical, canonical, 1000, 1000, "abc", "def"));
    }

    @Test public void rejectsCleartextAndPrivateDestinations() {
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("http://example.com/file"));
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://127.0.0.1/file"));
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://[::1]/file"));
    }

    @Test public void requireHttpsSyntaxBlocksIpLiteralsAndLocalHostnamesEvenUnderProxy() throws Exception {
        String[] blockedUrls = new String[] {
            "https://127.0.0.1/file",
            "https://192.168.1.1/file",
            "https://10.0.0.1/file",
            "https://198.18.0.1/file",
            "https://[::1]/file",
            "https://[fc00::1]/file",
            "https://localhost/file",
            "https://localhost./file",
            "https://admin.localhost/file",
            "https://printer.local/file",
            "https://metadata.internal/file",
            "https://router.lan/file",
            "https://1.0.0.127.in-addr.arpa/file"
        };
        for (String url : blockedUrls) {
            assertThrows("must reject proxy SSRF host: " + url, IllegalArgumentException.class, () -> GenericDownloadWorker.requireHttpsSyntax(url));
        }
        assertEquals("github.com", GenericDownloadWorker.requireHttpsSyntax("https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.34/app.apk").getHost());
        assertEquals("github.com", GenericDownloadWorker.requireHttpsSyntax("https://github.com:443/file").getHost());
    }

    @Test public void rejectsCredentialsFragmentsAndCustomPorts() {
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://user@example.com/file"));
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://example.com:8443/file"));
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://example.com/file#fragment"));
    }

    @Test public void parsesStrictContentRangeTotals() {
        assertEquals(4096L, GenericDownloadWorker.parseContentRangeTotal("bytes 0-0/4096"));
        assertThrows(IllegalStateException.class, () -> GenericDownloadWorker.parseContentRangeTotal("bytes */4096"));
        assertThrows(IllegalStateException.class, () -> GenericDownloadWorker.parseContentRangeTotal("bytes 0-0/*"));
        assertThrows(IllegalStateException.class, () -> GenericDownloadWorker.parseContentRangeTotal("garbage"));
    }

    @Test public void filtersDualStackAddressesAndAllowsClashIpv6FakeIpWithoutVpn() throws Exception {
        List<InetAddress> dualStack = GenericDownloadWorker.filterAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("8.8.8.8"),
                InetAddress.getByName("::"),
                InetAddress.getByName("::1")
            },
            false
        );
        assertEquals(1, dualStack.size());
        assertEquals("8.8.8.8", dualStack.get(0).getHostAddress());

        List<InetAddress> clashDualStack = GenericDownloadWorker.filterAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("198.18.0.1"),
                InetAddress.getByName("fdfe:dcba:9876::1"),
                InetAddress.getByName("::1")
            },
            false
        );
        assertEquals(2, clashDualStack.size());

        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.filterAllowedAddresses(
            "github.com",
            new InetAddress[] { InetAddress.getByName("127.0.0.1"), InetAddress.getByName("::1") },
            true
        ));
    }

    @Test public void allowsClashFakeIpForDomainsWhileRejectingRealPrivateIpsAndBareIpLiterals() throws Exception {
        // Domain-resolved standard Fake-IP allowed even without TRANSPORT_VPN (OpenClash / TProxy / Box4).
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("198.18.0.1"), true, false));
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("fc00::1"), true, false));
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("2001:2::1"), true, false));
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("fdfe:dcba:9876::1"), true, false));

        // VPN-only pools (fd00::/8, 100.64.0.0/10) allowed only when vpnActive == true.
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("fd00::1"), true, false));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("100.64.0.1"), true, false));
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("fd00::1"), true, true));
        assertTrue(GenericDownloadWorker.isPublic(InetAddress.getByName("100.64.0.1"), true, true));

        // Real private LAN / loopback / metadata / NAT64 / 6to4 ALWAYS rejected even under VPN.
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("127.0.0.1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("10.0.0.1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("172.16.0.1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("192.168.1.1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("169.254.169.254"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("::1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("fe80::1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("64:ff9b::127.0.0.1"), true, true));
        assertFalse(GenericDownloadWorker.isPublic(InetAddress.getByName("2002:0a00:0001::1"), true, true));

        // Bare Fake-IP literals in URLs are ALWAYS rejected (allowFakeIp == false).
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://198.18.0.1/file", true));
        assertThrows(IllegalArgumentException.class, () -> GenericDownloadWorker.requirePublicHttps("https://[fc00::1]/file", true));
    }
}
