package io.github.yachiyoclaw.update;

import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.MalformedURLException;
import java.net.URL;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Security policy, static manifest & multi-mirror CN routing, SSRF redirect guard, and tag-bound
 * ABI-aware release asset selection for the in-app updater.
 * Every release asset remains strictly bound to {@code Wayne1145/yachiyo-claw/releases/download/<tag>/<name>}
 * and every downloaded APK still requires SHA-256 plus Android signing-certificate lineage verification.
 */
final class UpdateDownloadPolicy {
    static final long MAX_APK_BYTES = 512L * 1024L * 1024L;
    static final int MAX_SIDECAR_BYTES = 4096;
    static final int MAX_RELEASE_JSON_BYTES = 512 * 1024;
    static final int MAX_REDIRECTS = 5;
    static final int MANIFEST_SCHEMA_VERSION = 1;
    static final String SOURCE_MODE_MIRROR = "mirror";
    static final String SOURCE_MODE_DIRECT = "direct";
    static final String GITHUB_HOST = "github.com";
    static final String GITHUB_API_HOST = "api.github.com";
    static final String LATEST_RELEASE_API_URL =
        "https://api.github.com/repos/Wayne1145/yachiyo-claw/releases/latest";
    static final String LATEST_MANIFEST_URL =
        "https://github.com/Wayne1145/yachiyo-claw/releases/latest/download/update-manifest.json";
    static final String OFFICIAL_RELEASES_PAGE_URL =
        "https://github.com/Wayne1145/yachiyo-claw/releases/latest";

    private static final String RELEASE_PREFIX = "/wayne1145/yachiyo-claw/releases/download/";
    private static final String LATEST_RELEASE_DOWNLOAD_PREFIX = "/wayne1145/yachiyo-claw/releases/latest/download/";
    private static final String RELEASE_PAGE_PREFIX = "/wayne1145/yachiyo-claw/releases";
    private static final String RELEASE_API_PREFIX = "/repos/wayne1145/yachiyo-claw/releases/";
    private static final String GITHUB_MIRROR_PREFIX = "/https://github.com" + RELEASE_PREFIX;
    private static final String GITHUB_LATEST_MIRROR_PREFIX = "/https://github.com" + LATEST_RELEASE_DOWNLOAD_PREFIX;
    private static final String GITHUB_API_MIRROR_PREFIX = "/https://api.github.com" + RELEASE_API_PREFIX;
    private static final Pattern SHA256 = Pattern.compile("(?i)^\\s*(?:sha256:)?([0-9a-f]{64})(?:\\s+[*]?.+)?\\s*$");
    private static final Pattern SEMVER = Pattern.compile("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$");
    private static final Pattern IPV4_LITERAL = Pattern.compile("^\\d{1,3}(?:\\.\\d{1,3}){3}$");

    /** Curated HTTPS GitHub release acceleration proxies for Mainland China networks, ordered by preference. */
    static final List<String> GITHUB_MIRROR_HOSTS = Collections.unmodifiableList(Arrays.asList(
        "ghfast.top",
        "gh-proxy.com",
        "ghproxy.net",
        "gh.ddlc.top",
        "github.moeyy.xyz"
    ));

    private static final Set<String> GITHUB_MIRROR_HOST_SET =
        Collections.unmodifiableSet(new HashSet<>(GITHUB_MIRROR_HOSTS));

    private static final Set<String> GITHUB_ASSET_CDN_HOSTS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "release-assets.githubusercontent.com",
        "objects.githubusercontent.com",
        "github-releases.githubusercontent.com"
    )));

    /** Edge CDN domain suffixes legitimately used by CN GitHub release acceleration mirrors for 302 hops. */
    private static final List<String> KNOWN_EDGE_CDN_SUFFIXES = Collections.unmodifiableList(Arrays.asList(
        ".r2.cloudflarestorage.com",
        ".fastly.net",
        ".akamaized.net",
        ".myqcloud.com",
        ".aliyuncs.com",
        ".byteimg.com"
    ));

    private static final List<String> MIRROR_REDIRECT_ASSET_PREFIXES = Collections.unmodifiableList(Arrays.asList(
        GITHUB_MIRROR_PREFIX,
        GITHUB_LATEST_MIRROR_PREFIX,
        "/https://release-assets.githubusercontent.com/",
        "/https://objects.githubusercontent.com/",
        "/https://github-releases.githubusercontent.com/"
    ));

    private static final Set<String> MAINLAND_CHINA_TIMEZONES = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "Asia/Shanghai",
        "Asia/Chongqing",
        "Asia/Chungking",
        "Asia/Harbin",
        "Asia/Urumqi",
        "Asia/Kashgar",
        "PRC"
    )));

    private UpdateDownloadPolicy() {}

    static URL requireInitialReleaseUrl(String value) throws MalformedURLException {
        URL url = new URL(value == null ? "" : value.trim());
        if (!isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath()) || !isReleaseSource(url)) {
            throw new IllegalArgumentException("update_url_not_allowed");
        }
        return url;
    }

    /** Strips any allowlisted CN mirror prefix to yield the canonical official GitHub release URL. */
    static URL canonicalGithubReleaseUrl(String value) throws MalformedURLException {
        URL validated = requireInitialReleaseUrl(value);
        String host = validated.getHost().toLowerCase(Locale.ROOT);
        if (GITHUB_HOST.equals(host)) {
            return validated;
        }
        String file = validated.getFile();
        if (file == null || !file.startsWith("/https://")) {
            throw new IllegalArgumentException("update_url_not_allowed");
        }
        URL unwrapped = new URL(file.substring(1));
        if (!isHttps(unwrapped)
            || unwrapped.getPort() != -1
            || hasPathTraversal(unwrapped.getPath())
            || !GITHUB_HOST.equals(unwrapped.getHost().toLowerCase(Locale.ROOT))
            || !unwrapped.getPath().toLowerCase(Locale.ROOT).startsWith(RELEASE_PREFIX)) {
            throw new IllegalArgumentException("update_url_not_allowed");
        }
        return unwrapped;
    }

    static URL mirrorUrlForHost(URL canonicalGithubUrl, String mirrorHost) throws MalformedURLException {
        URL canonical = canonicalGithubReleaseUrl(canonicalGithubUrl == null ? null : canonicalGithubUrl.toString());
        String normalizedHost = mirrorHost == null ? "" : mirrorHost.trim().toLowerCase(Locale.ROOT);
        if (!GITHUB_MIRROR_HOST_SET.contains(normalizedHost)) {
            throw new IllegalArgumentException("update_mirror_not_allowed");
        }
        return new URL("https://" + normalizedHost + "/" + canonical.toString());
    }

    /**
     * Builds the ordered transfer candidate list for a verified GitHub release asset.
     * In mirror mode, curated CN acceleration mirrors are prioritized first with official GitHub kept
     * as the final fallback; in direct mode, only official GitHub is queried.
     */
    static List<URL> candidateUrls(String value, boolean preferMirror) throws MalformedURLException {
        URL canonical = canonicalGithubReleaseUrl(value);
        List<URL> candidates = new ArrayList<>();
        if (preferMirror) {
            for (String host : GITHUB_MIRROR_HOSTS) {
                candidates.add(mirrorUrlForHost(canonical, host));
            }
            candidates.add(canonical);
        } else {
            candidates.add(canonical);
        }
        return Collections.unmodifiableList(candidates);
    }

    /**
     * Builds static {@code update-manifest.json} candidate URLs routed via {@code /releases/latest/download/}
     * which all {@code gh-proxy} mirrors natively support (unlike {@code api.github.com}).
     * In direct mode, returns empty so checkLatestRelease talks exclusively to official {@code api.github.com}.
     */
    static List<URL> manifestCandidateUrls(boolean preferMirror) throws MalformedURLException {
        if (!preferMirror) {
            return Collections.emptyList();
        }
        List<URL> candidates = new ArrayList<>();
        for (String host : GITHUB_MIRROR_HOSTS) {
            candidates.add(new URL("https://" + host + "/" + LATEST_MANIFEST_URL));
        }
        candidates.add(new URL(LATEST_MANIFEST_URL));
        return Collections.unmodifiableList(candidates);
    }

    /**
     * Builds official GitHub Release API endpoint(s).
     * In direct mode, strictly queries ONLY official {@code api.github.com}.
     * In mirror mode, official {@code api.github.com} serves as fallback if all static manifest mirrors fail.
     */
    static List<URL> releaseApiCandidateUrls(boolean preferMirror) throws MalformedURLException {
        URL official = new URL(LATEST_RELEASE_API_URL);
        return Collections.singletonList(official);
    }

    /**
     * Validates a release page URL ({@code html_url} / {@code releasePageUrl}) against the official repository
     * releases path, falling back to {@link #OFFICIAL_RELEASES_PAGE_URL} if missing or untrusted.
     */
    static String sanitizeReleasePageUrl(String value) {
        if (value == null || value.trim().isEmpty()) return OFFICIAL_RELEASES_PAGE_URL;
        try {
            URL url = new URL(value.trim());
            if (!isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath())) {
                return OFFICIAL_RELEASES_PAGE_URL;
            }
            String host = url.getHost().toLowerCase(Locale.ROOT);
            String path = url.getPath().toLowerCase(Locale.ROOT);
            boolean allowedPath = RELEASE_PAGE_PREFIX.equals(path) || path.startsWith(RELEASE_PAGE_PREFIX + "/");
            return GITHUB_HOST.equals(host) && allowedPath ? url.toString() : OFFICIAL_RELEASES_PAGE_URL;
        } catch (Exception ignored) {
            return OFFICIAL_RELEASES_PAGE_URL;
        }
    }

    static void requireAllowedReleaseApiUrl(URL url) {
        if (url == null || !isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath())) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String path = url.getPath().toLowerCase(Locale.ROOT);
        boolean officialApi = GITHUB_API_HOST.equals(host) && path.startsWith(RELEASE_API_PREFIX);
        boolean mirrorApi = GITHUB_MIRROR_HOST_SET.contains(host) && path.startsWith(GITHUB_API_MIRROR_PREFIX);
        if (!officialApi && !mirrorApi) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
    }

    /**
     * Validates redirect targets for static {@code update-manifest.json} fetches.
     * Strictly restricts hops to official GitHub release paths, official GitHub asset CDNs,
     * curated mirror root hosts (with pinned path prefixes), and same-domain mirror edge subdomains.
     * Deliberately EXCLUDES multi-tenant public cloud CDN suffixes (R2/OSS/COS/Fastly/etc.) so a
     * compromised mirror cannot redirect manifest reads to an attacker-controlled storage bucket.
     */
    static void requireAllowedManifestRedirect(URL url) {
        if (url == null || !isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath())) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty() || isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String path = url.getPath().toLowerCase(Locale.ROOT);
        boolean githubRelease = GITHUB_HOST.equals(host)
            && (path.startsWith(RELEASE_PREFIX) || path.startsWith(LATEST_RELEASE_DOWNLOAD_PREFIX));
        boolean githubMirror = isAllowedMirrorRedirect(host, path);
        boolean githubAssetCdn = GITHUB_ASSET_CDN_HOSTS.contains(host);
        boolean mirrorEdgeSubdomain = isMirrorEdgeSubdomain(host);
        if (!githubRelease && !githubMirror && !githubAssetCdn && !mirrorEdgeSubdomain) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
    }

    /**
     * Validates redirect targets for large APK and sidecar binary transfers.
     * Permits everything in {@link #requireAllowedManifestRedirect(URL)} plus known edge CDN suffixes
     * over HTTPS/443; every downloaded binary remains bound by mandatory SHA-256 and APK signing
     * certificate verification before installation.
     */
    static void requireAllowedRedirect(URL url) {
        if (url == null || !isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath())) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty() || isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String path = url.getPath().toLowerCase(Locale.ROOT);
        boolean githubRelease = GITHUB_HOST.equals(host)
            && (path.startsWith(RELEASE_PREFIX) || path.startsWith(LATEST_RELEASE_DOWNLOAD_PREFIX));
        boolean githubMirror = isAllowedMirrorRedirect(host, path);
        boolean githubAssetCdn = GITHUB_ASSET_CDN_HOSTS.contains(host);
        boolean mirrorEdgeSubdomain = isMirrorEdgeSubdomain(host);
        boolean knownEdgeCdn = isKnownEdgeCdnHost(host);
        if (!githubRelease && !githubMirror && !githubAssetCdn && !mirrorEdgeSubdomain && !knownEdgeCdn) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
    }

    /**
     * Defense-in-depth DNS SSRF guard invoked before connecting directly (without an HTTP proxy).
     * Blocks DNS-rebinding targets resolving to loopback, RFC1918 private, link-local, CGNAT, or IPv6 ULA.
     */
    static void requirePublicHost(URL url) throws Exception {
        if (url == null) throw new IllegalArgumentException("update_redirect_not_allowed");
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty() || isForbiddenHostLiteral(host)) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        InetAddress[] addresses = InetAddress.getAllByName(host);
        if (addresses == null || addresses.length == 0) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        for (InetAddress address : addresses) {
            if (isPrivateOrNonGlobalAddress(address)) {
                throw new IllegalArgumentException("update_redirect_not_allowed");
            }
        }
    }

    static boolean isPrivateOrNonGlobalAddress(InetAddress address) {
        if (address == null) return true;
        if (address.isAnyLocalAddress()
            || address.isLoopbackAddress()
            || address.isLinkLocalAddress()
            || address.isSiteLocalAddress()
            || address.isMulticastAddress()) {
            return true;
        }
        byte[] raw = address.getAddress();
        if (address instanceof Inet4Address && raw.length == 4) {
            return isPrivateOrReservedIpv4(raw, 0);
        }
        if (address instanceof Inet6Address && raw.length == 16) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            int b2 = raw[2] & 0xFF;
            int b3 = raw[3] & 0xFF;
            // IPv6 Unique Local Address fc00::/7
            if ((b0 & 0xFE) == 0xFC) return true;
            // IPv6 Discard-Only 100::/64 (RFC 6666)
            if (b0 == 0x01 && b1 == 0x00 && allZero(raw, 2, 8)) return true;
            // IPv6 Documentation 2001:db8::/32 (RFC 3849) & Teredo 2001:0000::/32
            if (b0 == 0x20 && b1 == 0x01 && ((b2 == 0x0D && b3 == 0xB8) || (b2 == 0x00 && b3 == 0x00))) return true;
            // IPv6 NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215)
            if (b0 == 0x00 && b1 == 0x64 && b2 == 0xFF && b3 == 0x9B) {
                if ((raw[4] == 0x00 && raw[5] == 0x01) || allZero(raw, 4, 12)) return true;
            }
            // IPv6 6to4 2002::/16 embedding a non-global IPv4 address (RFC 3056)
            if (b0 == 0x20 && b1 == 0x02 && isPrivateOrReservedIpv4(raw, 2)) return true;
            // Deprecated IPv4-compatible ::/96 and IPv4-mapped ::ffff:0:0/96
            if (allZero(raw, 0, 10)) {
                boolean ipv4Mapped = (raw[10] & 0xFF) == 0xFF && (raw[11] & 0xFF) == 0xFF;
                boolean ipv4Compat = raw[10] == 0 && raw[11] == 0;
                if (ipv4Mapped || ipv4Compat) {
                    return isPrivateOrReservedIpv4(raw, 12);
                }
            }
        }
        return false;
    }

    private static boolean allZero(byte[] raw, int startInclusive, int endExclusive) {
        for (int i = startInclusive; i < endExclusive; i++) {
            if (raw[i] != 0) return false;
        }
        return true;
    }

    private static boolean isPrivateOrReservedIpv4(byte[] raw, int offset) {
        int b0 = raw[offset] & 0xFF;
        int b1 = raw[offset + 1] & 0xFF;
        int b2 = raw[offset + 2] & 0xFF;
        if (b0 == 0 || b0 == 10 || b0 == 127) return true;
        if (b0 == 100 && b1 >= 64 && b1 <= 127) return true; // RFC 6598 CGNAT 100.64.0.0/10
        if (b0 == 169 && b1 == 254) return true; // Link-local / cloud metadata
        if (b0 == 172 && b1 >= 16 && b1 <= 31) return true; // RFC 1918
        if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return true; // 192.0.0.0/24 & TEST-NET-1
        if (b0 == 192 && b1 == 168) return true; // RFC 1918
        if (b0 == 198 && (b1 == 18 || b1 == 19)) return true; // Benchmark 198.18.0.0/15
        if (b0 == 198 && b1 == 51 && b2 == 100) return true; // TEST-NET-2
        if (b0 == 203 && b1 == 0 && b2 == 113) return true; // TEST-NET-3
        if (b0 >= 224) return true; // Multicast / reserved
        return false;
    }

    static boolean isForbiddenHostLiteral(String host) {
        if (host == null || host.isEmpty()) return true;
        String lower = host.toLowerCase(Locale.ROOT);
        if (lower.startsWith("[") || lower.contains(":") || IPV4_LITERAL.matcher(lower).matches()) return true;
        return "localhost".equals(lower)
            || lower.endsWith(".localhost")
            || lower.endsWith(".local")
            || lower.endsWith(".internal")
            || lower.endsWith(".lan")
            || lower.endsWith(".arpa");
    }

    static String normalizeSourceMode(String mode) {
        if (mode == null) throw new IllegalArgumentException("update_source_mode_invalid");
        String normalized = mode.trim().toLowerCase(Locale.ROOT);
        if (SOURCE_MODE_MIRROR.equals(normalized) || SOURCE_MODE_DIRECT.equals(normalized)) {
            return normalized;
        }
        throw new IllegalArgumentException("update_source_mode_invalid");
    }

    static String sourceKindForUrl(URL url) {
        if (url == null) return SOURCE_MODE_DIRECT;
        String host = url.getHost().toLowerCase(Locale.ROOT);
        return (GITHUB_MIRROR_HOST_SET.contains(host) || isMirrorEdgeSubdomain(host))
            ? SOURCE_MODE_MIRROR
            : SOURCE_MODE_DIRECT;
    }

    static String sourceHostForUrl(URL url) {
        if (url == null) return GITHUB_HOST;
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (GITHUB_MIRROR_HOST_SET.contains(host) || isMirrorEdgeSubdomain(host)) return host;
        if (GITHUB_API_HOST.equals(host) || GITHUB_HOST.equals(host) || GITHUB_ASSET_CDN_HOSTS.contains(host)) {
            return GITHUB_HOST;
        }
        return host;
    }

    static boolean isLikelyMainlandChina(Locale locale, TimeZone timeZone) {
        if (locale != null && "CN".equalsIgnoreCase(locale.getCountry())) {
            return true;
        }
        return timeZone != null && MAINLAND_CHINA_TIMEZONES.contains(timeZone.getID());
    }

    /**
     * Determines whether the updater should accelerate via Mainland China mirrors.
     * Explicit user preference always wins; before regional IP detection completes (or if Cloudflare trace
     * timed out on CN networks), device locale/timezone provides a fast zero-network fallback.
     */
    static boolean resolvePreferMirror(
        String explicitMode,
        boolean githubMirrorSetting,
        boolean regionInitialized,
        String detectedCountry,
        Locale locale,
        TimeZone timeZone
    ) {
        if (SOURCE_MODE_MIRROR.equalsIgnoreCase(explicitMode)) return true;
        if (SOURCE_MODE_DIRECT.equalsIgnoreCase(explicitMode)) return false;
        if (githubMirrorSetting) return true;
        if (regionInitialized) return false;
        if ("CN".equalsIgnoreCase(detectedCountry)) return true;
        return isLikelyMainlandChina(locale, timeZone);
    }

    static String parseSha256(String value) {
        if (value == null) return null;
        Matcher matcher = SHA256.matcher(value);
        return matcher.matches() ? matcher.group(1).toLowerCase(Locale.ROOT) : null;
    }

    static String safeVersion(String value) {
        if (value == null || !value.matches("[0-9A-Za-z._-]{1,64}")) {
            throw new IllegalArgumentException("invalid_update_version");
        }
        return value;
    }

    static String normalizeVersionTag(String value) {
        if (value == null) return "";
        String trimmed = value.trim();
        return trimmed.startsWith("v") || trimmed.startsWith("V") ? trimmed.substring(1) : trimmed;
    }

    /** Compares semantic versions (x.y.z with optional prerelease); returns {@code >0} when left > right. */
    static int compareVersions(String leftTag, String rightTag) {
        if (leftTag == null || rightTag == null) return 0;
        Matcher left = SEMVER.matcher(leftTag.trim());
        Matcher right = SEMVER.matcher(rightTag.trim());
        if (!left.matches() || !right.matches()) return 0;
        for (int group = 1; group <= 3; group++) {
            long l = Long.parseLong(left.group(group));
            long r = Long.parseLong(right.group(group));
            if (l != r) return Long.compare(l, r);
        }
        String leftPre = left.group(4);
        String rightPre = right.group(4);
        if (leftPre == null && rightPre == null) return 0;
        if (leftPre == null) return 1;
        if (rightPre == null) return -1;
        return comparePrerelease(leftPre, rightPre);
    }

    /** Compares semantic versions (x.y.z with optional prerelease) without external dependencies. */
    static boolean isNewerVersion(String currentVersion, String releaseTag) {
        if (currentVersion == null || releaseTag == null) return false;
        Matcher current = SEMVER.matcher(currentVersion.trim());
        Matcher release = SEMVER.matcher(releaseTag.trim());
        if (!current.matches() || !release.matches()) return false;
        return compareVersions(releaseTag, currentVersion) > 0;
    }

    private static int comparePrerelease(String left, String right) {
        String[] leftParts = left.split("\\.");
        String[] rightParts = right.split("\\.");
        int len = Math.min(leftParts.length, rightParts.length);
        for (int i = 0; i < len; i++) {
            String lp = leftParts[i];
            String rp = rightParts[i];
            if (lp.equals(rp)) continue;
            boolean lNum = lp.matches("\\d+");
            boolean rNum = rp.matches("\\d+");
            if (lNum && rNum) {
                int cmp = Long.compare(Long.parseLong(lp), Long.parseLong(rp));
                if (cmp != 0) return cmp;
            } else if (lNum) {
                return -1;
            } else if (rNum) {
                return 1;
            } else {
                int cmp = lp.compareTo(rp);
                if (cmp != 0) return cmp;
            }
        }
        return Integer.compare(leftParts.length, rightParts.length);
    }

    /**
     * Scores a release APK candidate for the current Android device ABI.
     * Prefers exact-ABI slim APKs (e.g. {@code arm64-slim}) on arm64-v8a devices for much smaller,
     * faster downloads, while rejecting incompatible ABIs and debug builds.
     */
    static int scoreApkAsset(String assetName, String primaryAbi) {
        if (assetName == null) return -1;
        String name = assetName.trim().toLowerCase(Locale.ROOT);
        if (!name.endsWith(".apk") || name.contains("debug")) return -1;

        String abi = primaryAbi == null ? "arm64-v8a" : primaryAbi.trim().toLowerCase(Locale.ROOT);
        boolean isArm64Device = abi.contains("arm64") || abi.contains("aarch64");
        boolean isX8664Device = abi.contains("x86_64");
        boolean isArm32Device = abi.contains("armeabi") || abi.contains("armv7");

        boolean mentionsX8664 = name.contains("x86_64") || name.contains("amd64");
        boolean mentionsX8632 = !mentionsX8664 && (name.contains("x86") || name.contains("i686"));
        boolean mentionsArm64 = name.contains("arm64") || name.contains("aarch64");
        boolean mentionsArm32 = name.contains("armeabi") || name.contains("armv7");
        boolean mentionsUniversal = name.contains("universal");

        // Reject explicit wrong-ABI packages so an arm64 phone never downloads an x86_64 APK or vice versa.
        if (!mentionsUniversal) {
            if (mentionsX8664 && !isX8664Device) return -1;
            if (mentionsX8632 && !abi.equals("x86")) return -1;
            if (mentionsArm64 && !isArm64Device) return -1;
            if (mentionsArm32 && !isArm32Device) return -1;
        }

        int score = 0;
        if (name.contains("yachiyo")) score += 8;
        if (name.contains("release")) score += 4;
        if ((isArm64Device && mentionsArm64) || (isX8664Device && mentionsX8664) || (isArm32Device && mentionsArm32)) {
            score += 16;
        } else if (mentionsUniversal) {
            score += 2;
        }
        if (isSlimApkName(name)) score += 6;
        return score;
    }

    static boolean isSlimApkName(String assetName) {
        if (assetName == null) return false;
        String lower = assetName.toLowerCase(Locale.ROOT);
        return lower.contains("slim") || lower.contains("lite");
    }

    static String detectApkAbiLabel(String assetName) {
        if (assetName == null) return "universal";
        String lower = assetName.toLowerCase(Locale.ROOT);
        if (lower.contains("universal")) return "universal";
        if (lower.contains("arm64") || lower.contains("aarch64")) return "arm64-v8a";
        if (lower.contains("x86_64") || lower.contains("amd64")) return "x86_64";
        if (lower.contains("armeabi") || lower.contains("armv7")) return "armeabi-v7a";
        return "universal";
    }

    /**
     * Enforces strict tag + filename binding on an official GitHub release asset URL:
     * {@code https://github.com/Wayne1145/yachiyo-claw/releases/download/<expectedTagName>/<expectedAssetName>}.
     * Prevents a hijacked mirror from advertising a forged newer tag pointing at an older signed APK.
     */
    static boolean isTagBoundReleaseAssetUrl(String urlValue, String expectedTagName, String expectedAssetName) {
        if (urlValue == null || expectedTagName == null || expectedAssetName == null) return false;
        String tag = expectedTagName.trim();
        String file = expectedAssetName.trim();
        if (tag.isEmpty() || file.isEmpty() || file.contains("/") || file.contains("\\") || file.contains("..")) {
            return false;
        }
        try {
            safeVersion(tag);
            URL parsed = new URL(urlValue.trim());
            if (!isHttps(parsed) || parsed.getPort() != -1 || hasPathTraversal(parsed.getPath())) return false;
            if (!GITHUB_HOST.equals(parsed.getHost().toLowerCase(Locale.ROOT))) return false;
            if (parsed.getQuery() != null || parsed.getRef() != null) return false;
            String path = parsed.getPath();
            if (path == null || !path.toLowerCase(Locale.ROOT).startsWith(RELEASE_PREFIX)) return false;
            String suffix = path.substring(RELEASE_PREFIX.length());
            return suffix.equals(tag + "/" + file);
        } catch (Exception ignored) {
            return false;
        }
    }

    static final class ReleaseAsset {
        final String name;
        final String downloadUrl;
        final long size;
        final String digest;
        final String explicitSidecarUrl;

        ReleaseAsset(String name, String downloadUrl, long size, String digest) {
            this(name, downloadUrl, size, digest, null);
        }

        ReleaseAsset(String name, String downloadUrl, long size, String digest, String explicitSidecarUrl) {
            this.name = name == null ? "" : name.trim();
            this.downloadUrl = downloadUrl == null ? "" : downloadUrl.trim();
            this.size = Math.max(0L, size);
            this.digest = digest;
            this.explicitSidecarUrl = explicitSidecarUrl == null ? null : explicitSidecarUrl.trim();
        }
    }

    static final class VerifiedApkAsset {
        final String name;
        final String canonicalUrl;
        final long size;
        final String sha256;
        final String sha256SidecarUrl;
        final String abi;
        final boolean slim;
        final int score;

        VerifiedApkAsset(
            String name,
            String canonicalUrl,
            long size,
            String sha256,
            String sha256SidecarUrl,
            String abi,
            boolean slim,
            int score
        ) {
            this.name = name;
            this.canonicalUrl = canonicalUrl;
            this.size = size;
            this.sha256 = sha256;
            this.sha256SidecarUrl = sha256SidecarUrl;
            this.abi = abi;
            this.slim = slim;
            this.score = score;
        }
    }

    /**
     * Filters and ranks release assets for the current device ABI, keeping only verifiable APKs
     * whose canonical URLs strictly bind to {@code /releases/download/<expectedTagName>/<name>}.
     */
    static List<VerifiedApkAsset> selectVerifiedApkAssets(
        List<ReleaseAsset> assets,
        String primaryAbi,
        String expectedTagName
    ) {
        if (assets == null || assets.isEmpty() || expectedTagName == null || expectedTagName.trim().isEmpty()) {
            return Collections.emptyList();
        }
        String tag = expectedTagName.trim();
        List<VerifiedApkAsset> selected = new ArrayList<>();
        for (ReleaseAsset asset : assets) {
            if (asset == null || asset.name.isEmpty() || asset.downloadUrl.isEmpty()) continue;
            int score = scoreApkAsset(asset.name, primaryAbi);
            if (score < 0) continue;
            if (asset.size <= 0L || asset.size > MAX_APK_BYTES) continue;
            if (!isTagBoundReleaseAssetUrl(asset.downloadUrl, tag, asset.name)) continue;
            String canonicalUrl = tryCanonicalGithubUrl(asset.downloadUrl);
            if (canonicalUrl == null) continue;
            String sha256 = parseSha256(asset.digest);
            String sidecarUrl = resolveVerifiedSidecarUrl(assets, asset, tag);
            if (sha256 == null && sidecarUrl == null) continue;
            selected.add(new VerifiedApkAsset(
                asset.name,
                canonicalUrl,
                asset.size,
                sha256,
                sidecarUrl,
                detectApkAbiLabel(asset.name),
                isSlimApkName(asset.name),
                score
            ));
        }
        selected.sort((left, right) -> {
            int byScore = Integer.compare(right.score, left.score);
            if (byScore != 0) return byScore;
            int bySize = Long.compare(left.size, right.size);
            if (bySize != 0) return bySize;
            return left.name.compareToIgnoreCase(right.name);
        });
        return Collections.unmodifiableList(selected);
    }

    private static String resolveVerifiedSidecarUrl(List<ReleaseAsset> assets, ReleaseAsset apk, String tag) {
        String exactName = apk.name + ".sha256";
        String stemName = apk.name.replaceAll("(?i)\\.apk$", ".sha256");
        if (apk.explicitSidecarUrl != null && !apk.explicitSidecarUrl.isEmpty()) {
            if (isTagBoundReleaseAssetUrl(apk.explicitSidecarUrl, tag, exactName)
                || isTagBoundReleaseAssetUrl(apk.explicitSidecarUrl, tag, stemName)) {
                return tryCanonicalGithubUrl(apk.explicitSidecarUrl);
            }
            return null;
        }
        String exactLower = exactName.toLowerCase(Locale.ROOT);
        String stemLower = stemName.toLowerCase(Locale.ROOT);
        String fallback = null;
        for (ReleaseAsset candidate : assets) {
            if (candidate == null || candidate.name.isEmpty()) continue;
            String lower = candidate.name.toLowerCase(Locale.ROOT);
            if (exactLower.equals(lower) && isTagBoundReleaseAssetUrl(candidate.downloadUrl, tag, candidate.name)) {
                String canonical = tryCanonicalGithubUrl(candidate.downloadUrl);
                if (canonical != null) return canonical;
            } else if (fallback == null
                && stemLower.equals(lower)
                && isTagBoundReleaseAssetUrl(candidate.downloadUrl, tag, candidate.name)) {
                fallback = tryCanonicalGithubUrl(candidate.downloadUrl);
            }
        }
        return fallback;
    }

    private static String tryCanonicalGithubUrl(String url) {
        try {
            URL parsed = new URL(url == null ? "" : url.trim());
            if (!isHttps(parsed) || parsed.getPort() != -1 || hasPathTraversal(parsed.getPath())) return null;
            if (!GITHUB_HOST.equals(parsed.getHost().toLowerCase(Locale.ROOT))) return null;
            if (!parsed.getPath().toLowerCase(Locale.ROOT).startsWith(RELEASE_PREFIX)) return null;
            return parsed.toString();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static boolean isHttps(URL url) {
        return "https".equalsIgnoreCase(url.getProtocol()) && url.getUserInfo() == null;
    }

    private static boolean hasPathTraversal(String path) {
        if (path == null) return true;
        String lower = path.toLowerCase(Locale.ROOT);
        return lower.contains("/../") || lower.endsWith("/..") || lower.contains("%2e%2e");
    }

    private static boolean isReleaseSource(URL url) {
        String host = url.getHost().toLowerCase(Locale.ROOT);
        String path = url.getPath().toLowerCase(Locale.ROOT);
        return (GITHUB_HOST.equals(host) && path.startsWith(RELEASE_PREFIX))
            || (GITHUB_MIRROR_HOST_SET.contains(host) && path.startsWith(GITHUB_MIRROR_PREFIX));
    }

    private static boolean isAllowedMirrorRedirect(String host, String path) {
        if (!GITHUB_MIRROR_HOST_SET.contains(host)) return false;
        for (String prefix : MIRROR_REDIRECT_ASSET_PREFIXES) {
            if (path.startsWith(prefix)) return true;
        }
        return false;
    }

    private static boolean isMirrorEdgeSubdomain(String host) {
        for (String mirror : GITHUB_MIRROR_HOSTS) {
            if (host.endsWith("." + mirror) && host.length() > mirror.length() + 1) {
                return true;
            }
        }
        return false;
    }

    private static boolean isKnownEdgeCdnHost(String host) {
        for (String suffix : KNOWN_EDGE_CDN_SUFFIXES) {
            if (host.endsWith(suffix) && host.length() > suffix.length() + 1) {
                return true;
            }
        }
        return false;
    }
}
