package io.github.yachiyoclaw.update;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.URL;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import org.junit.Test;

public class UpdateDownloadPolicyTest {
    @Test
    public void acceptsOnlyTrustedHttpsReleaseSources() throws Exception {
        assertEquals(
            "github.com",
            UpdateDownloadPolicy.requireInitialReleaseUrl(
                "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.5/app.apk"
            ).getHost()
        );
        for (String mirrorHost : UpdateDownloadPolicy.GITHUB_MIRROR_HOSTS) {
            assertEquals(
                mirrorHost,
                UpdateDownloadPolicy.requireInitialReleaseUrl(
                    "https://" + mirrorHost + "/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.5/app.apk"
                ).getHost()
            );
        }
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireInitialReleaseUrl(
            "http://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.5/app.apk"
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireInitialReleaseUrl(
            "https://github.com/other/repo/releases/download/v0.0.5/app.apk"
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireInitialReleaseUrl(
            "https://ghfast.top/https://github.com/other/repo/releases/download/v0.0.5/app.apk"
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireInitialReleaseUrl(
            "https://evil-mirror.example.com/https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.5/app.apk"
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireInitialReleaseUrl(
            "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.5/../../other/app.apk"
        ));
    }

    @Test
    public void canonicalizesMirroredAndDirectReleaseUrlsWithoutDoubleWrapping() throws Exception {
        String canonical = "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/yachiyo-arm64-slim.apk";
        String mirrored = "https://ghfast.top/" + canonical;
        assertEquals(canonical, UpdateDownloadPolicy.canonicalGithubReleaseUrl(canonical).toString());
        assertEquals(canonical, UpdateDownloadPolicy.canonicalGithubReleaseUrl(mirrored).toString());

        List<URL> mirrorCandidates = UpdateDownloadPolicy.candidateUrls(mirrored, true);
        assertEquals(UpdateDownloadPolicy.GITHUB_MIRROR_HOSTS.size() + 1, mirrorCandidates.size());
        assertEquals("ghfast.top", mirrorCandidates.get(0).getHost());
        assertEquals("gh-proxy.com", mirrorCandidates.get(1).getHost());
        assertEquals("github.com", mirrorCandidates.get(mirrorCandidates.size() - 1).getHost());

        List<URL> directCandidates = UpdateDownloadPolicy.candidateUrls(mirrored, false);
        assertEquals(1, directCandidates.size());
        assertEquals(canonical, directCandidates.get(0).toString());
    }

    @Test
    public void acceptsOnlyGithubAndAllowlistedMirrorAssetRedirects() throws Exception {
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://release-assets.githubusercontent.com/github-production-release-asset/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://release-assets.githubusercontent.com:443/github-production-release-asset/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://objects.githubusercontent.com/github-production-release-asset-2e65be/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://objects-origin.githubusercontent.com/github-production-release-asset/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://media.githubusercontent.com/media/Wayne1145/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://github-releases.githubusercontent.com/12345/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/download/v1/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghfast.top/https:/github.com/Wayne1145/yachiyo-claw/releases/download/v1/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghfast.top/Wayne1145/yachiyo-claw/releases/download/v1/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://gh-proxy.com/https://release-assets.githubusercontent.com/123/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://gh-proxy.org/https://github.com/Wayne1145/yachiyo-claw/releases/download/v1/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghproxy.net/https://objects.githubusercontent.com/123/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://ghproxy.net/https:/objects-origin.githubusercontent.com/123/app.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://edge1.ghfast.top/cache/yachiyo.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://dl.gh-proxy.com/blob/yachiyo.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://mirror-edge.r2.cloudflarestorage.com/yachiyo.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://d123.cloudfront.net/yachiyo.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://edge.workers.dev/yachiyo.apk"));
        UpdateDownloadPolicy.requireAllowedRedirect(new URL("https://cdn.volces.com/yachiyo.apk"));

        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://example.com/app.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://ghfast.top/https://example.com/app.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("http://edge1.ghfast.top/cache/yachiyo.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://127.0.0.1/yachiyo.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://192.168.1.10/yachiyo.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://localhost/yachiyo.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://release-assets.githubusercontent.com:444/github-production-release-asset/app.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://user@release-assets.githubusercontent.com/github-production-release-asset/app.apk")
        ));
    }

    @Test
    public void blocksPrivateLoopbackLinkLocalAndCgnatAddressesForSsrfDefense() throws Exception {
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("127.0.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("10.0.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("172.16.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("192.168.1.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("169.254.169.254")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("100.64.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("192.0.2.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("198.51.100.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("203.0.113.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("fc00::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("fe80::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("64:ff9b::127.0.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("64:ff9b::10.0.0.1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("64:ff9b:1::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("2001:db8::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("100::1")));
        assertTrue(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("2002:0a00:0001::1")));
        assertFalse(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("8.8.8.8")));
        assertFalse(UpdateDownloadPolicy.isPrivateOrNonGlobalAddress(InetAddress.getByName("2606:4700:4700::1111")));
    }

    @Test
    public void allowsClashFakeIpForAllowlistedDomainsWhileBlockingRealPrivateNetworks() throws Exception {
        // Standard Fake-IP pools (198.18.0.0/15, fc00::/18, 2001:2::/48, and Clash default IPv6
        // fdfe:dcba:9876::/64) allowed for domain names even without TRANSPORT_VPN (OpenClash/TProxy/Box4).
        UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("198.18.0.1"),
                InetAddress.getByName("198.19.255.254"),
                InetAddress.getByName("fc00::1"),
                InetAddress.getByName("fc00:3fff::1"),
                InetAddress.getByName("2001:2::1"),
                InetAddress.getByName("fdfe:dcba:9876::1")
            },
            false
        );

        // Outside fc00::/18 (e.g. fc00:4000::1) remains blocked even under VPN.
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] { InetAddress.getByName("fc00:4000::1") },
            true
        ));

        // fd00::/8 and 100.64.0.0/10 are blocked without VPN, allowed only when vpnActive == true.
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] { InetAddress.getByName("fd00::1") },
            false
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] { InetAddress.getByName("100.64.0.1") },
            false
        ));
        UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("fd00::1"),
                InetAddress.getByName("fdfe:dcba:9876::1"),
                InetAddress.getByName("100.64.0.1")
            },
            true
        );

        // Bare IP literals are NEVER allowed even if the IP is in a Fake-IP pool.
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedAddresses(
            "198.18.0.1",
            new InetAddress[] { InetAddress.getByName("198.18.0.1") },
            true
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://198.18.0.1/yachiyo.apk")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedRedirect(
            new URL("https://[fc00::1]/yachiyo.apk")
        ));

        // Real LAN, loopback, metadata, TEST-NET, NAT64, and 6to4 remain strictly blocked EVEN under VPN.
        String[] alwaysBlocked = new String[] {
            "0.0.0.1", "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1",
            "169.254.169.254", "192.0.2.1", "198.51.100.1", "203.0.113.1",
            "::1", "fe80::1", "ff02::1", "2001:db8::1", "100::1",
            "64:ff9b::127.0.0.1", "64:ff9b::198.18.0.1", "2002:0a00:0001::1", "2002:c612:0001::1"
        };
        for (String ip : alwaysBlocked) {
            assertThrows(
                "must stay blocked under VPN: " + ip,
                IllegalArgumentException.class,
                () -> UpdateDownloadPolicy.requireAllowedAddresses(
                    "github.com",
                    new InetAddress[] { InetAddress.getByName(ip) },
                    true
                )
            );
        }
    }

    @Test
    public void acceptsExplicitPort443AndMergeSlashesCanonicalization() throws Exception {
        String canonicalWithPort = "https://github.com:443/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk";
        assertEquals(canonicalWithPort, UpdateDownloadPolicy.canonicalGithubReleaseUrl(canonicalWithPort).toString());

        String mergeSlashesMirror = "https://ghfast.top/https:/github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk";
        assertEquals(
            "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/app.apk",
            UpdateDownloadPolicy.canonicalGithubReleaseUrl(mergeSlashesMirror).toString()
        );
        UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://objects-origin.githubusercontent.com:443/github-production-release-asset/update-manifest.json")
        );
        UpdateDownloadPolicy.requireAllowedReleaseApiUrl(
            new URL("https://api.github.com:443/repos/Wayne1145/yachiyo-claw/releases/latest")
        );
        // Untrusted user-content hosts must still be rejected for manifests even though *.githubusercontent.com works for verified APKs.
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://raw.githubusercontent.com/attacker/repo/main/update-manifest.json")
        ));
    }

    @Test
    public void rejectsMultiTenantCloudSuffixesOnManifestRedirectsWhileAllowingGithubAndMirrorDomains() throws Exception {
        UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json")
        );
        UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://release-assets.githubusercontent.com/github-production-release-asset/update-manifest.json")
        );
        UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://ghfast.top/https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json")
        );
        UpdateDownloadPolicy.requireAllowedManifestRedirect(
            new URL("https://edge1.ghfast.top/cache/update-manifest.json")
        );

        String[] forbiddenManifestCloudUrls = new String[] {
            "https://attacker.r2.cloudflarestorage.com/update-manifest.json",
            "https://attacker.aliyuncs.com/update-manifest.json",
            "https://attacker.myqcloud.com/update-manifest.json",
            "https://attacker.fastly.net/update-manifest.json",
            "https://attacker.akamaized.net/update-manifest.json",
            "https://attacker.byteimg.com/update-manifest.json",
            "https://example.com/update-manifest.json"
        };
        for (String forbidden : forbiddenManifestCloudUrls) {
            assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedManifestRedirect(new URL(forbidden)));
        }
    }

    @Test
    public void filtersDualStackAdGuardZeroedAaaaAddressesWithoutFailingValidHost() throws Exception {
        List<InetAddress> dualStack = UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("140.82.121.4"),
                InetAddress.getByName("::"),
                InetAddress.getByName("::1")
            },
            false
        );
        assertEquals(1, dualStack.size());
        assertEquals("140.82.121.4", dualStack.get(0).getHostAddress());

        List<InetAddress> fakeIpDualStack = UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("198.18.0.1"),
                InetAddress.getByName("fdfe:dcba:9876::1"),
                InetAddress.getByName("::")
            },
            false
        );
        assertEquals(2, fakeIpDualStack.size());

        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedAddresses(
            "github.com",
            new InetAddress[] {
                InetAddress.getByName("127.0.0.1"),
                InetAddress.getByName("::1"),
                InetAddress.getByName("::")
            },
            true
        ));
    }

    @Test
    public void accountsForSingleSegmentMergePeakEvenWhenRemainingBytesIsZero() {
        long headroom = 64L * 1024L * 1024L;
        // Chunked FileChannel writes in-place and renames atomically (0 extra merge peak).
        assertEquals(headroom, YachiyoUpdateWorker.requiredFreeBytes(0L, 80_000_000L, 8));
        assertEquals(30_000_000L + headroom, YachiyoUpdateWorker.requiredFreeBytes(30_000_000L, 80_000_000L, 8));
        assertEquals(headroom, YachiyoUpdateWorker.requiredFreeBytes(0L, 80_000_000L, 1));
    }

    @Test
    public void buildsStaticManifestMirrorsInMirrorModeAndDirectApiOnlyInDirectMode() throws Exception {
        List<URL> mirrorManifests = UpdateDownloadPolicy.manifestCandidateUrls(true);
        assertEquals(UpdateDownloadPolicy.GITHUB_MIRROR_HOSTS.size() + 1, mirrorManifests.size());
        assertEquals("ghfast.top", mirrorManifests.get(0).getHost());
        assertTrue(mirrorManifests.get(0).toString().endsWith("/releases/latest/download/update-manifest.json"));
        assertEquals("github.com", mirrorManifests.get(mirrorManifests.size() - 1).getHost());
        for (URL candidate : mirrorManifests) {
            UpdateDownloadPolicy.requireAllowedManifestRedirect(candidate);
        }

        assertTrue(UpdateDownloadPolicy.manifestCandidateUrls(false).isEmpty());

        List<URL> directOnly = UpdateDownloadPolicy.releaseApiCandidateUrls(false);
        assertEquals(1, directOnly.size());
        assertEquals("api.github.com", directOnly.get(0).getHost());
        UpdateDownloadPolicy.requireAllowedReleaseApiUrl(directOnly.get(0));

        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedReleaseApiUrl(
            new URL("https://api.github.com/repos/other/repo/releases/latest")
        ));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.requireAllowedReleaseApiUrl(
            new URL("https://ghfast.top/https://api.github.com/repos/other/repo/releases/latest")
        ));
    }

    @Test
    public void sanitizesReleasePageUrlsAgainstUntrustedHostsAndSchemes() {
        String validTagUrl = "https://github.com/Wayne1145/yachiyo-claw/releases/tag/v0.0.30";
        assertEquals(validTagUrl, UpdateDownloadPolicy.sanitizeReleasePageUrl(validTagUrl));
        assertEquals(
            "https://github.com/Wayne1145/yachiyo-claw/releases",
            UpdateDownloadPolicy.sanitizeReleasePageUrl("https://github.com/Wayne1145/yachiyo-claw/releases")
        );
        assertEquals(
            UpdateDownloadPolicy.OFFICIAL_RELEASES_PAGE_URL,
            UpdateDownloadPolicy.sanitizeReleasePageUrl("https://phishing.example.com/Wayne1145/yachiyo-claw/releases/tag/v9.9.9")
        );
        assertEquals(
            UpdateDownloadPolicy.OFFICIAL_RELEASES_PAGE_URL,
            UpdateDownloadPolicy.sanitizeReleasePageUrl("https://github.com/other/repo/releases/tag/v9.9.9")
        );
        assertEquals(
            UpdateDownloadPolicy.OFFICIAL_RELEASES_PAGE_URL,
            UpdateDownloadPolicy.sanitizeReleasePageUrl("intent://evil/#Intent;end")
        );
        assertEquals(
            UpdateDownloadPolicy.OFFICIAL_RELEASES_PAGE_URL,
            UpdateDownloadPolicy.sanitizeReleasePageUrl("http://github.com/Wayne1145/yachiyo-claw/releases/tag/v0.0.30")
        );
        assertEquals(
            UpdateDownloadPolicy.OFFICIAL_RELEASES_PAGE_URL,
            UpdateDownloadPolicy.sanitizeReleasePageUrl("https://github.com/Wayne1145/yachiyo-claw/releases/../evil")
        );
    }

    @Test
    public void resolvesMainlandChinaMirrorDefaultsAndHonorsExplicitPreference() {
        assertTrue(UpdateDownloadPolicy.resolvePreferMirror(
            null, false, false, "", Locale.CHINA, TimeZone.getTimeZone("Asia/Shanghai")
        ));
        assertFalse(UpdateDownloadPolicy.resolvePreferMirror(
            null, false, false, "", Locale.US, TimeZone.getTimeZone("America/Los_Angeles")
        ));
        // Explicit user disable (regionInitialized=true, githubMirror=false) overrides CN locale heuristic.
        assertFalse(UpdateDownloadPolicy.resolvePreferMirror(
            null, false, true, "CN", Locale.CHINA, TimeZone.getTimeZone("Asia/Shanghai")
        ));
        // Explicit user enable overrides US locale.
        assertTrue(UpdateDownloadPolicy.resolvePreferMirror(
            null, true, true, "US", Locale.US, TimeZone.getTimeZone("America/Los_Angeles")
        ));
        assertEquals("auto", UpdateDownloadPolicy.normalizeSourceMode(" AUTO "));
        assertEquals("mirror", UpdateDownloadPolicy.normalizeSourceMode("MIRROR"));
        assertEquals("direct", UpdateDownloadPolicy.normalizeSourceMode(" direct "));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.normalizeSourceMode("custom"));

        // Under active VPN/proxy, cold-start CN githubMirror=true no longer locks updater to slow mirrors.
        assertFalse(UpdateDownloadPolicy.resolvePreferMirror(
            null, true, true, "CN", Locale.CHINA, TimeZone.getTimeZone("Asia/Shanghai"), true
        ));
        // Explicit user mirror pin still wins when explicitly requested.
        assertTrue(UpdateDownloadPolicy.resolvePreferMirror(
            "mirror", true, true, "CN", Locale.CHINA, TimeZone.getTimeZone("Asia/Shanghai"), true
        ));
    }

    @Test
    public void putsOfficialGithubFirstUnderVpnInAutoModeAndIsolatesDirectMode() throws Exception {
        String canonical = "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.32/yachiyo-arm64-slim.apk";
        List<URL> autoVpn = UpdateDownloadPolicy.candidateUrls(canonical, "auto", true, true);
        assertEquals("github.com", autoVpn.get(0).getHost());
        assertEquals(UpdateDownloadPolicy.GITHUB_MIRROR_HOSTS.size() + 1, autoVpn.size());

        List<URL> directOnly = UpdateDownloadPolicy.candidateUrls(canonical, "direct", true, true);
        assertEquals(1, directOnly.size());
        assertEquals("github.com", directOnly.get(0).getHost());
    }

    @Test
    public void prefersArm64SlimApkForArm64DevicesAndRejectsIncompatibleOrUnverifiableAssets() {
        String base = "https://github.com/Wayne1145/yachiyo-claw/releases/download/v0.0.30/";
        String digest = "a".repeat(64);
        List<UpdateDownloadPolicy.ReleaseAsset> assets = Arrays.asList(
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-debug.apk", base + "yachiyo-claw-v0.0.30-debug.apk", 30_000_000L, "sha256:" + digest),
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-x86_64-release.apk", base + "yachiyo-claw-v0.0.30-x86_64-release.apk", 40_000_000L, "sha256:" + digest),
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-universal-release.apk", base + "yachiyo-claw-v0.0.30-universal-release.apk", 110_000_000L, "sha256:" + digest),
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-arm64-v8a-release.apk", base + "yachiyo-claw-v0.0.30-arm64-v8a-release.apk", 85_000_000L, "sha256:" + digest),
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-arm64-slim-release.apk", base + "yachiyo-claw-v0.0.30-arm64-slim-release.apk", 42_000_000L, "sha256:" + digest),
            new UpdateDownloadPolicy.ReleaseAsset("yachiyo-claw-v0.0.30-arm64-slim-unsigned.apk", base + "yachiyo-claw-v0.0.30-arm64-slim-unsigned.apk", 40_000_000L, null)
        );

        List<UpdateDownloadPolicy.VerifiedApkAsset> arm64Choices =
            UpdateDownloadPolicy.selectVerifiedApkAssets(assets, "arm64-v8a", "v0.0.30");
        assertEquals(3, arm64Choices.size());
        assertEquals("yachiyo-claw-v0.0.30-arm64-slim-release.apk", arm64Choices.get(0).name);
        assertTrue(arm64Choices.get(0).slim);
        assertEquals("arm64-v8a", arm64Choices.get(0).abi);
        assertEquals("yachiyo-claw-v0.0.30-arm64-v8a-release.apk", arm64Choices.get(1).name);
        assertEquals("yachiyo-claw-v0.0.30-universal-release.apk", arm64Choices.get(2).name);

        List<UpdateDownloadPolicy.VerifiedApkAsset> x86Choices =
            UpdateDownloadPolicy.selectVerifiedApkAssets(assets, "x86_64", "v0.0.30");
        assertEquals(2, x86Choices.size());
        assertEquals("yachiyo-claw-v0.0.30-x86_64-release.apk", x86Choices.get(0).name);
        assertEquals("yachiyo-claw-v0.0.30-universal-release.apk", x86Choices.get(1).name);

        // Strict tag binding: a forged tag v9.9.9 pointing to v0.0.30 APKs MUST be rejected.
        assertTrue(UpdateDownloadPolicy.selectVerifiedApkAssets(assets, "arm64-v8a", "v9.9.9").isEmpty());
        assertFalse(UpdateDownloadPolicy.isTagBoundReleaseAssetUrl(
            base + "yachiyo-claw-v0.0.30-arm64-slim-release.apk",
            "v9.9.9",
            "yachiyo-claw-v0.0.30-arm64-slim-release.apk"
        ));
        assertFalse(UpdateDownloadPolicy.isTagBoundReleaseAssetUrl(
            base + "different-name.apk",
            "v0.0.30",
            "yachiyo-claw-v0.0.30-arm64-slim-release.apk"
        ));
    }

    @Test
    public void comparesSemanticVersionsAccurately() {
        assertTrue(UpdateDownloadPolicy.isNewerVersion("0.0.29", "v0.0.30"));
        assertTrue(UpdateDownloadPolicy.isNewerVersion("0.0.30-beta.1", "v0.0.30"));
        assertFalse(UpdateDownloadPolicy.isNewerVersion("0.0.30", "v0.0.30"));
        assertFalse(UpdateDownloadPolicy.isNewerVersion("0.0.30", "v0.0.29"));
        assertFalse(UpdateDownloadPolicy.isNewerVersion("invalid", "v0.0.30"));
    }

    @Test
    public void rejectsSameVersionAndDowngradePackages() {
        UpdatePackageVerifier.requireVersionIncrease(13, 14);
        assertThrows(IllegalArgumentException.class, () -> UpdatePackageVerifier.requireVersionIncrease(13, 13));
        assertThrows(IllegalArgumentException.class, () -> UpdatePackageVerifier.requireVersionIncrease(13, 12));
    }

    @Test
    public void enforcesStrictSigningCertificateMatching() {
        UpdatePackageVerifier.requireMatchingFingerprints(
            new HashSet<>(Arrays.asList("cert-old", "cert-new")),
            Collections.singleton("cert-new"),
            false
        );
        assertThrows(SecurityException.class, () -> UpdatePackageVerifier.requireMatchingFingerprints(
            Collections.singleton("cert-trusted"),
            Collections.singleton("cert-attacker"),
            false
        ));
        assertThrows(SecurityException.class, () -> UpdatePackageVerifier.requireMatchingFingerprints(
            new HashSet<>(Arrays.asList("cert-a", "cert-b")),
            Collections.singleton("cert-a"),
            true
        ));
    }

    @Test
    public void parsesDigestAndSidecarLines() {
        String digest = "a".repeat(64);
        assertEquals(digest, UpdateDownloadPolicy.parseSha256("sha256:" + digest));
        assertEquals(digest, UpdateDownloadPolicy.parseSha256(digest + "  app.apk"));
        assertNull(UpdateDownloadPolicy.parseSha256("not-a-hash"));
    }

    @Test
    public void acceptsOnlyBoundedFilesystemSafeVersions() {
        assertEquals("0.0.6-beta.1", UpdateDownloadPolicy.safeVersion("0.0.6-beta.1"));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.safeVersion("../0.0.6"));
        assertThrows(IllegalArgumentException.class, () -> UpdateDownloadPolicy.safeVersion("v".repeat(65)));
    }

    @Test
    public void resolvesHttpAndSocks5UpdateProxiesAsUnresolvedAndRejectsHttpsProxy() {
        assertEquals(Proxy.NO_PROXY, YachiyoUpdateWorker.resolveProxy(""));
        // https:// proxies are rejected because Proxy.Type.HTTP speaks plaintext CONNECT rather than TLS-to-proxy.
        assertEquals(Proxy.NO_PROXY, YachiyoUpdateWorker.resolveProxy("https://proxy.example.com"));
        assertEquals(Proxy.NO_PROXY, YachiyoUpdateWorker.resolveProxy("https://proxy.example.com:8443"));

        Proxy httpProxy = YachiyoUpdateWorker.resolveProxy("http://proxy.example.com");
        assertEquals(Proxy.Type.HTTP, httpProxy.type());
        assertEquals(80, ((InetSocketAddress) httpProxy.address()).getPort());
        assertTrue(((InetSocketAddress) httpProxy.address()).isUnresolved());

        Proxy httpCustomPort = YachiyoUpdateWorker.resolveProxy("http://proxy.example.com:8080");
        assertEquals(Proxy.Type.HTTP, httpCustomPort.type());
        assertEquals(8080, ((InetSocketAddress) httpCustomPort.address()).getPort());
        assertTrue(((InetSocketAddress) httpCustomPort.address()).isUnresolved());

        Proxy socks5Proxy = YachiyoUpdateWorker.resolveProxy("socks5://127.0.0.1:7891");
        assertEquals(Proxy.Type.SOCKS, socks5Proxy.type());
        assertEquals(7891, ((InetSocketAddress) socks5Proxy.address()).getPort());
        assertTrue(((InetSocketAddress) socks5Proxy.address()).isUnresolved());

        Proxy socks5DefaultPort = YachiyoUpdateWorker.resolveProxy("socks5://127.0.0.1");
        assertEquals(Proxy.Type.SOCKS, socks5DefaultPort.type());
        assertEquals(1080, ((InetSocketAddress) socks5DefaultPort.address()).getPort());
        assertTrue(((InetSocketAddress) socks5DefaultPort.address()).isUnresolved());
    }

    @Test
    public void enforcesTaskAndGlobalWifiOnlyConstraintsAndCachesVerifiedApkSnapshot() {
        assertFalse(YachiyoUpdatePlugin.requiresUnmeteredNetwork(false, false));
        assertTrue(YachiyoUpdatePlugin.requiresUnmeteredNetwork(true, false));
        assertTrue(YachiyoUpdatePlugin.requiresUnmeteredNetwork(false, true));
        assertTrue(YachiyoUpdatePlugin.requiresUnmeteredNetwork(true, true));

        String digest = "a".repeat(64);
        YachiyoUpdatePlugin.VerifiedApkSnapshot snapshot =
            new YachiyoUpdatePlugin.VerifiedApkSnapshot("/data/app/update-0.0.34.apk", 50_000_000L, 1_700_000_000L, digest, 33L);
        assertTrue(snapshot.matches("/data/app/update-0.0.34.apk", 50_000_000L, 1_700_000_000L, digest.toUpperCase(Locale.ROOT), 33L));
        assertFalse(snapshot.matches("/data/app/update-0.0.34.apk", 50_000_001L, 1_700_000_000L, digest, 33L));
        assertFalse(snapshot.matches("/data/app/update-0.0.34.apk", 50_000_000L, 1_700_000_001L, digest, 33L));
        assertFalse(snapshot.matches("/data/app/update-0.0.34.apk", 50_000_000L, 1_700_000_000L, "b".repeat(64), 33L));
        assertFalse(snapshot.matches("/data/app/update-0.0.34.apk", 50_000_000L, 1_700_000_000L, digest, 34L));
        assertFalse(snapshot.matches("/data/app/other.apk", 50_000_000L, 1_700_000_000L, digest, 33L));
    }
}
