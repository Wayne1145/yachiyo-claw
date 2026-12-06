package io.github.yachiyoclaw.update;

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
 * Security policy, multi-mirror CN routing, and ABI-aware release asset selection for the in-app updater.
 * All transfer URLs remain strictly pinned to the official {@code Wayne1145/yachiyo-claw} GitHub repository
 * (either directly or via curated HTTPS prefix mirrors), and every downloaded APK still requires SHA-256
 * plus Android signing-certificate lineage verification before installation.
 */
final class UpdateDownloadPolicy {
    static final long MAX_APK_BYTES = 512L * 1024L * 1024L;
    static final int MAX_SIDECAR_BYTES = 4096;
    static final int MAX_RELEASE_JSON_BYTES = 512 * 1024;
    static final int MAX_REDIRECTS = 5;
    static final String SOURCE_MODE_MIRROR = "mirror";
    static final String SOURCE_MODE_DIRECT = "direct";
    static final String GITHUB_HOST = "github.com";
    static final String GITHUB_API_HOST = "api.github.com";
    static final String LATEST_RELEASE_API_URL =
        "https://api.github.com/repos/Wayne1145/yachiyo-claw/releases/latest";
    static final String OFFICIAL_RELEASES_PAGE_URL =
        "https://github.com/Wayne1145/yachiyo-claw/releases/latest";

    private static final String RELEASE_PREFIX = "/wayne1145/yachiyo-claw/releases/download/";
    private static final String RELEASE_PAGE_PREFIX = "/wayne1145/yachiyo-claw/releases";
    private static final String RELEASE_API_PREFIX = "/repos/wayne1145/yachiyo-claw/releases/";
    private static final String GITHUB_MIRROR_PREFIX = "/https://github.com" + RELEASE_PREFIX;
    private static final String GITHUB_API_MIRROR_PREFIX = "/https://api.github.com" + RELEASE_API_PREFIX;
    private static final Pattern SHA256 = Pattern.compile("(?i)^\\s*(?:sha256:)?([0-9a-f]{64})(?:\\s+[*]?.+)?\\s*$");
    private static final Pattern SEMVER = Pattern.compile("^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?$");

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

    private static final List<String> MIRROR_REDIRECT_ASSET_PREFIXES = Collections.unmodifiableList(Arrays.asList(
        GITHUB_MIRROR_PREFIX,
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
     * Builds ordered release-metadata API endpoints.
     * In mirror mode, mirror-proxied API URLs race alongside official {@code api.github.com} to avoid
     * CN timeouts / CGNAT HTTP 403 rate limits; in direct mode, ONLY official {@code api.github.com}
     * is queried so zero traffic touches third-party mirrors.
     */
    static List<URL> releaseApiCandidateUrls(boolean preferMirror) throws MalformedURLException {
        URL official = new URL(LATEST_RELEASE_API_URL);
        if (!preferMirror) {
            return Collections.singletonList(official);
        }
        List<URL> candidates = new ArrayList<>();
        for (String host : GITHUB_MIRROR_HOSTS) {
            candidates.add(new URL("https://" + host + "/" + LATEST_RELEASE_API_URL));
        }
        candidates.add(official);
        return Collections.unmodifiableList(candidates);
    }

    /**
     * Validates a release page URL ({@code html_url}) against the official repository releases path,
     * falling back to {@link #OFFICIAL_RELEASES_PAGE_URL} if missing or untrusted.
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
        String path = url.getPath().toLowerCase(Locale.ROOT);
        boolean officialApi = GITHUB_API_HOST.equals(host) && path.startsWith(RELEASE_API_PREFIX);
        boolean mirrorApi = GITHUB_MIRROR_HOST_SET.contains(host) && path.startsWith(GITHUB_API_MIRROR_PREFIX);
        if (!officialApi && !mirrorApi) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
    }

    static void requireAllowedRedirect(URL url) {
        if (url == null || !isHttps(url) || url.getPort() != -1 || hasPathTraversal(url.getPath())) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
        String host = url.getHost().toLowerCase(Locale.ROOT);
        String path = url.getPath().toLowerCase(Locale.ROOT);
        boolean githubRelease = GITHUB_HOST.equals(host) && path.startsWith(RELEASE_PREFIX);
        boolean githubMirror = isAllowedMirrorRedirect(host, path);
        boolean githubAssetCdn = GITHUB_ASSET_CDN_HOSTS.contains(host);
        if (!githubRelease && !githubMirror && !githubAssetCdn) {
            throw new IllegalArgumentException("update_redirect_not_allowed");
        }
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
        return GITHUB_MIRROR_HOST_SET.contains(host) ? SOURCE_MODE_MIRROR : SOURCE_MODE_DIRECT;
    }

    static String sourceHostForUrl(URL url) {
        if (url == null) return GITHUB_HOST;
        String host = url.getHost().toLowerCase(Locale.ROOT);
        if (GITHUB_MIRROR_HOST_SET.contains(host)) return host;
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

    /** Compares semantic versions (x.y.z with optional prerelease) without external dependencies. */
    static boolean isNewerVersion(String currentVersion, String releaseTag) {
        if (currentVersion == null || releaseTag == null) return false;
        Matcher current = SEMVER.matcher(currentVersion.trim());
        Matcher release = SEMVER.matcher(releaseTag.trim());
        if (!current.matches() || !release.matches()) return false;
        for (int group = 1; group <= 3; group++) {
            long c = Long.parseLong(current.group(group));
            long r = Long.parseLong(release.group(group));
            if (r != c) return r > c;
        }
        String currentPre = current.group(4);
        String releasePre = release.group(4);
        if (currentPre == null && releasePre == null) return false;
        if (currentPre != null && releasePre == null) return true;
        if (currentPre == null) return false;
        return comparePrerelease(releasePre, currentPre) > 0;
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

    static final class ReleaseAsset {
        final String name;
        final String downloadUrl;
        final long size;
        final String digest;

        ReleaseAsset(String name, String downloadUrl, long size, String digest) {
            this.name = name == null ? "" : name.trim();
            this.downloadUrl = downloadUrl == null ? "" : downloadUrl.trim();
            this.size = Math.max(0L, size);
            this.digest = digest;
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
     * whose download URLs point to the pinned official GitHub release path.
     */
    static List<VerifiedApkAsset> selectVerifiedApkAssets(List<ReleaseAsset> assets, String primaryAbi) {
        if (assets == null || assets.isEmpty()) return Collections.emptyList();
        List<VerifiedApkAsset> selected = new ArrayList<>();
        for (ReleaseAsset asset : assets) {
            if (asset == null || asset.name.isEmpty() || asset.downloadUrl.isEmpty()) continue;
            int score = scoreApkAsset(asset.name, primaryAbi);
            if (score < 0) continue;
            if (asset.size <= 0L || asset.size > MAX_APK_BYTES) continue;
            String canonicalUrl = tryCanonicalGithubUrl(asset.downloadUrl);
            if (canonicalUrl == null) continue;
            String sha256 = parseSha256(asset.digest);
            String sidecarUrl = findSidecarCanonicalUrl(assets, asset.name);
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

    private static String findSidecarCanonicalUrl(List<ReleaseAsset> assets, String apkName) {
        String exactName = (apkName + ".sha256").toLowerCase(Locale.ROOT);
        String stemName = apkName.replaceAll("(?i)\\.apk$", ".sha256").toLowerCase(Locale.ROOT);
        String fallback = null;
        for (ReleaseAsset candidate : assets) {
            if (candidate == null || candidate.name.isEmpty()) continue;
            String lower = candidate.name.toLowerCase(Locale.ROOT);
            if (exactName.equals(lower)) {
                String canonical = tryCanonicalGithubUrl(candidate.downloadUrl);
                if (canonical != null) return canonical;
            } else if (fallback == null && stemName.equals(lower)) {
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
}
