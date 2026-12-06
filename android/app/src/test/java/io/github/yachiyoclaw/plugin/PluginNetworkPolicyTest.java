package io.github.yachiyoclaw.plugin;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import io.github.yachiyoclaw.rustcore.RustCallResult;
import java.net.InetAddress;
import java.net.Inet6Address;
import java.net.URI;
import java.util.List;
import org.junit.Test;

public final class PluginNetworkPolicyTest {
    @Test
    public void rejectsPrivateAndLoopbackAddresses() throws Exception {
        assertFalse(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("127.0.0.1")));
        assertFalse(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("10.0.0.1")));
        assertFalse(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("192.168.1.1")));
        assertFalse(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("100.64.0.1")));
        assertFalse(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("fd00::1")));
        byte[] mappedLoopback = new byte[16];
        mappedLoopback[10] = (byte) 0xff;
        mappedLoopback[11] = (byte) 0xff;
        mappedLoopback[12] = 127;
        mappedLoopback[15] = 1;
        assertFalse(PluginNetworkPolicy.isPublicAddress(Inet6Address.getByAddress(null, mappedLoopback, -1)));
        assertTrue(PluginNetworkPolicy.isPublicAddress(InetAddress.getByName("8.8.8.8")));
    }

    @Test
    public void resolvesAndPinsOnlyPublicAddresses() throws Exception {
        InetAddress publicAddress = InetAddress.getByAddress("api.example.com", new byte[] {8, 8, 8, 8});
        PluginNetworkPolicy.ResolvedUri resolved = PluginNetworkPolicy.resolveAllowedPublicHttps(
            "https://api.example.com/v1",
            List.of("api.example.com"),
            host -> new InetAddress[] {publicAddress}
        );

        assertEquals("api.example.com", resolved.uri.getHost());
        assertEquals(List.of(publicAddress), resolved.addresses);
        assertThrows(
            UnsupportedOperationException.class,
            () -> resolved.addresses.add(publicAddress)
        );
    }

    @Test
    public void rejectsAResolutionSetContainingAnyPrivateAddress() throws Exception {
        InetAddress publicAddress = InetAddress.getByAddress(new byte[] {8, 8, 8, 8});
        InetAddress privateAddress = InetAddress.getByAddress(new byte[] {10, 0, 0, 1});
        assertThrows(
            SecurityException.class,
            () -> PluginNetworkPolicy.resolveAllowedPublicHttps(
                "https://api.example.com/v1",
                List.of("api.example.com"),
                host -> new InetAddress[] {publicAddress, privateAddress}
            )
        );
    }

    @Test
    public void validateWithRustCoreFallsBackCleanlyOnJvmWhenNativeLibraryIsAbsent() throws Exception {
        InetAddress publicAddress = InetAddress.getByAddress("api.example.com", new byte[] {8, 8, 8, 8});
        InetAddress privateAddress = InetAddress.getByAddress("lan.internal", new byte[] {(byte) 192, (byte) 168, 1, 20});

        URI allowed = PluginNetworkPolicy.validateWithRustCore(
            null,
            "https://api.example.com/data",
            false,
            host -> new InetAddress[] {publicAddress}
        );
        assertEquals("api.example.com", allowed.getHost());

        assertThrows(
            SecurityException.class,
            () -> PluginNetworkPolicy.validateWithRustCore(
                null,
                "https://lan.internal/data",
                false,
                host -> new InetAddress[] {privateAddress}
            )
        );

        URI allowedLan = PluginNetworkPolicy.validateWithRustCore(
            null,
            "https://lan.internal/data",
            true,
            host -> new InetAddress[] {privateAddress}
        );
        assertEquals("lan.internal", allowedLan.getHost());
    }

    @Test
    public void evaluatesRustSsrfEnvelopesForAllowDenyAndUnavailableFallback() throws Exception {
        URI target = new URI("https://api.example.com/mcp");
        assertEquals(
            target,
            PluginNetworkPolicy.evaluateRustSsrfResult(
                target,
                new RustCallResult(true, "{\"allowed\":true,\"host\":\"api.example.com\"}", null, null, false)
            )
        );
        assertThrows(
            SecurityException.class,
            () -> PluginNetworkPolicy.evaluateRustSsrfResult(
                target,
                new RustCallResult(true, "{\"allowed\":false,\"code\":\"ssrf_blocked\"}", null, null, false)
            )
        );
        assertThrows(
            SecurityException.class,
            () -> PluginNetworkPolicy.evaluateRustSsrfResult(
                target,
                new RustCallResult(false, null, "ssrf_blocked", "blocked loopback", false)
            )
        );
        assertNull(
            PluginNetworkPolicy.evaluateRustSsrfResult(
                target,
                new RustCallResult(false, null, "unavailable", "native library not loaded", false)
            )
        );
        assertTrue(PluginNetworkPolicy.buildRustSsrfRequestJson("https://api.example.com/a", false).contains("\"allowPrivateLan\":false"));
    }
}
