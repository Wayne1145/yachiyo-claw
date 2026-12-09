package io.github.yachiyoclaw.download;

import android.content.SharedPreferences;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.ProxyInfo;
import androidx.work.Constraints;
import androidx.work.NetworkType;
import androidx.work.WorkManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import io.github.yachiyoclaw.NativeCallValues;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Shared, process-persistent transport preferences. Callers retain their own URL and hash policy. */
@CapacitorPlugin(name = "YachiyoDownloads")
public final class YachiyoDownloadSettingsPlugin extends Plugin {
    private static final String PREFS = "yachiyo-downloads";
    private static final String PROXY = "proxy";
    private static final String THREADS = "threads";
    private static final String WIFI_ONLY = "wifiOnly";
    private static final String RETRY_COUNT = "retryCount";
    private static final String HUGGING_FACE_MIRROR = "huggingFaceMirror";
    private static final String GITHUB_MIRROR = "githubMirror";
    private static final String LINUX_MIRROR = "linuxMirror";
    private static final String REGION_INITIALIZED = "regionInitialized";
    private static final String DETECTED_COUNTRY = "detectedCountry";
    private static final String HUGGING_FACE_ORIGIN = "https://huggingface.co";
    private static final String HUGGING_FACE_MIRROR_ORIGIN = "https://hf-mirror.com";
    private static final String GITHUB_ORIGIN = "https://github.com/";
    private static final String GITHUB_MIRROR_ORIGIN = "https://ghfast.top/";
    private static final String ALPINE_ORIGIN = "https://dl-cdn.alpinelinux.org/alpine";
    private static final String ALPINE_MIRROR_ORIGIN = "https://mirrors.tuna.tsinghua.edu.cn/alpine";
    private static final String UBUNTU_CDIMAGE_ORIGIN = "https://cdimage.ubuntu.com/";
    private static final String UBUNTU_CDIMAGE_MIRROR_ORIGIN = "https://mirrors.tuna.tsinghua.edu.cn/ubuntu-cdimage/";
    private static final String ANDROID_COMMANDLINE_TOOLS =
        "https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip";
    private static final String ANDROID_COMMANDLINE_TOOLS_MIRROR =
        "https://mirrors.cloud.tencent.com/AndroidSDK/commandlinetools-linux-11076708_latest.zip";
    private static final String COUNTRY_TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";
    private static final String NAV_PREFS = "yachiyo-nav";
    private static final String PENDING_ROUTE = "pendingRoute";
    static final int DEFAULT_THREADS = 8;
    static final int DEFAULT_RETRY = 3;
    private static final int READ_CHUNK_MAX = 1024 * 1024;
    private static final int COUNTRY_RESPONSE_MAX = 16 * 1024;
    private static final Pattern IPV4_LITERAL = Pattern.compile("^\\d{1,3}(?:\\.\\d{1,3}){3}$");
    private final ExecutorService regionExecutor = Executors.newSingleThreadExecutor();

    /** Records an in-app route requested from outside the webview (e.g. a download notification tap). */
    public static void setPendingRoute(android.content.Context context, String route) {
        context.getSharedPreferences(NAV_PREFS, android.content.Context.MODE_PRIVATE).edit().putString(PENDING_ROUTE, route).apply();
    }

    public static SharedPreferences preferences(android.content.Context context) {
        return context.getSharedPreferences(PREFS, android.content.Context.MODE_PRIVATE);
    }

    public static String proxy(android.content.Context context) {
        return preferences(context).getString(PROXY, "");
    }

    /**
     * Checks whether the current active network is routed over an Android VPN transport
     * (e.g. Clash/Mihomo/sing-box TUN). Using {@code getActiveNetwork()} respects per-app VPN bypass.
     */
    public static boolean isVpnTransportActive(Context context) {
        if (context == null) return false;
        try {
            ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
            if (manager == null) return false;
            Network active = manager.getActiveNetwork();
            if (active == null) return false;
            NetworkCapabilities capabilities = manager.getNetworkCapabilities(active);
            return capabilities != null && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN);
        } catch (RuntimeException ignored) {
            return false;
        }
    }

    /**
     * Resolves the effective proxy for {@code targetUrl} by checking:
     * 1) App custom proxy setting ({@code http://}, {@code https://}, {@code socks5://}, {@code socks://}),
     * 2) JVM/Android default {@link ProxySelector}, and
     * 3) Android system {@link ConnectivityManager#getDefaultProxy()} with exclusion-list filtering.
     * Returns {@code null} when direct (no HTTP/SOCKS proxy); callers should NEVER force {@code Proxy.NO_PROXY}
     * unless an explicit proxy bypass is intended.
     */
    public static Proxy resolveProxy(Context context, URL targetUrl) {
        String custom = context == null ? "" : proxy(context);
        String sysHost = null;
        int sysPort = -1;
        String[] exclusionList = null;
        if (context != null) {
            try {
                ConnectivityManager manager = context.getSystemService(ConnectivityManager.class);
                ProxyInfo info = manager == null ? null : manager.getDefaultProxy();
                if (info != null && info.getHost() != null && !info.getHost().isBlank() && info.getPort() > 0) {
                    sysHost = info.getHost();
                    sysPort = info.getPort();
                    exclusionList = info.getExclusionList();
                }
            } catch (RuntimeException ignored) {}
        }
        URI targetUri = null;
        if (targetUrl != null) {
            try { targetUri = targetUrl.toURI(); } catch (Exception ignored) {}
        }
        return resolveProxy(custom, sysHost, sysPort, exclusionList, ProxySelector.getDefault(), targetUri);
    }

    public static boolean hasActiveProxy(Context context, URL targetUrl) {
        Proxy resolved = resolveProxy(context, targetUrl);
        return resolved != null && resolved.type() != Proxy.Type.DIRECT;
    }

    /** Pure-JVM proxy resolver covering custom settings, ProxySelector, and Android system ProxyInfo. */
    public static Proxy resolveProxy(
        String customProxySetting,
        String systemProxyHost,
        int systemProxyPort,
        String[] systemExclusionList,
        ProxySelector selector,
        URI targetUri
    ) {
        Proxy explicit = parseExplicitProxy(customProxySetting);
        if (explicit != null) return explicit;
        if (selector != null && targetUri != null) {
            try {
                List<Proxy> selected = selector.select(targetUri);
                if (selected != null) {
                    for (Proxy candidate : selected) {
                        if (candidate != null && candidate.type() != Proxy.Type.DIRECT && candidate.address() != null) {
                            return candidate;
                        }
                    }
                }
            } catch (RuntimeException ignored) {}
        }
        if (systemProxyHost != null && !systemProxyHost.isBlank() && systemProxyPort > 0 && systemProxyPort <= 65535) {
            String targetHost = targetUri == null ? null : targetUri.getHost();
            if (!isExcludedFromProxy(targetHost, systemExclusionList)) {
                return new Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(systemProxyHost.trim(), systemProxyPort));
            }
        }
        return null;
    }

    /**
     * Parses an explicit app proxy URL ({@code http://}, {@code socks5://}, {@code socks://}) without
     * performing synchronous DNS on the calling thread; returns {@code null} when unset or invalid.
     */
    public static Proxy parseExplicitProxy(String value) {
        if (value == null || value.isBlank()) return null;
        String trimmed = value.trim();
        if (!isValidProxy(trimmed)) return null;
        try {
            URI uri = new URI(trimmed);
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            boolean socks = "socks5".equals(scheme) || "socks".equals(scheme);
            int port = uri.getPort();
            if (port <= 0) {
                port = socks ? 1080 : 80;
            }
            return new Proxy(
                socks ? Proxy.Type.SOCKS : Proxy.Type.HTTP,
                InetSocketAddress.createUnresolved(uri.getHost(), port)
            );
        } catch (Exception ignored) {
            return null;
        }
    }

    static boolean isExcludedFromProxy(String targetHost, String[] exclusionList) {
        if (targetHost == null || targetHost.isBlank() || exclusionList == null || exclusionList.length == 0) {
            return false;
        }
        String host = targetHost.trim().toLowerCase(Locale.ROOT);
        for (String rawPattern : exclusionList) {
            if (rawPattern == null) continue;
            String pattern = rawPattern.trim().toLowerCase(Locale.ROOT);
            if (pattern.isEmpty()) continue;
            if ("*".equals(pattern)) return true;
            if (pattern.startsWith("*.")) {
                String suffix = pattern.substring(1);
                String bare = pattern.substring(2);
                if (host.equals(bare) || host.endsWith(suffix)) return true;
            } else if (pattern.startsWith(".")) {
                if (host.equals(pattern.substring(1)) || host.endsWith(pattern)) return true;
            } else if (host.equals(pattern) || host.endsWith("." + pattern)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Opens an HTTP connection using {@code activeProxy} when non-direct, or delegates to the JVM/Android
     * default system proxy path ({@code url.openConnection()}) rather than forcing {@code Proxy.NO_PROXY}.
     */
    public static HttpURLConnection openConnection(URL url, Proxy activeProxy) throws IOException {
        if (activeProxy != null && activeProxy.type() != Proxy.Type.DIRECT) {
            return (HttpURLConnection) url.openConnection(activeProxy);
        }
        return (HttpURLConnection) url.openConnection();
    }

    public static boolean isIpLiteralHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String lower = host.trim().toLowerCase(Locale.ROOT);
        while (lower.endsWith(".")) lower = lower.substring(0, lower.length() - 1);
        return lower.startsWith("[") || lower.contains(":") || IPV4_LITERAL.matcher(lower).matches();
    }

    /**
     * Rejects bare IP literals and local/intranet hostnames (including trailing-dot FQDN forms)
     * across both direct and proxied transports so a proxy with DIRECT LAN rules cannot be abused for SSRF.
     */
    public static boolean isForbiddenHostLiteral(String host) {
        if (host == null || host.isBlank()) return true;
        String lower = host.trim().toLowerCase(Locale.ROOT);
        while (lower.endsWith(".")) lower = lower.substring(0, lower.length() - 1);
        if (lower.isEmpty() || isIpLiteralHost(lower)) return true;
        return "localhost".equals(lower)
            || lower.endsWith(".localhost")
            || lower.endsWith(".local")
            || lower.endsWith(".internal")
            || lower.endsWith(".lan")
            || lower.endsWith(".arpa");
    }

    /**
     * Strict RFC global-unicast check blocking loopback, RFC1918 private LAN, link-local / cloud metadata,
     * CGNAT, benchmark, TEST-NET, multicast, reserved, IPv6 ULA, discard, documentation, Teredo, NAT64,
     * and 6to4/mapped/compat embeddings of non-global IPv4.
     */
    public static boolean isPrivateOrNonGlobalAddress(InetAddress address) {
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

    /**
     * Identifies standard Fake-IP pools used by Clash/Mihomo/sing-box/OpenClash/KernelSU TProxy/Box4
     * ({@code 198.18.0.0/15}, {@code 2001:2::/48}, {@code fc00::/18}, and Clash default IPv6 Fake-IP
     * {@code fdfe:dcba:9876::/64}), plus VPN-only pools ({@code fd00::/8}, {@code 100.64.0.0/10}) when
     * {@code vpnActive == true}. Real LAN, loopback, link-local, cloud metadata, TEST-NET, NAT64, and
     * 6to4 NEVER match.
     */
    public static boolean isFakeIpAddress(InetAddress address, boolean vpnActive) {
        if (address == null) return false;
        byte[] raw = address.getAddress();
        if (address instanceof Inet4Address && raw.length == 4) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            if (b0 == 198 && (b1 == 18 || b1 == 19)) return true; // 198.18.0.0/15
            if (vpnActive && b0 == 100 && b1 >= 64 && b1 <= 127) return true; // 100.64.0.0/10 under active VPN
            return false;
        }
        if (address instanceof Inet6Address && raw.length == 16) {
            int b0 = raw[0] & 0xFF;
            int b1 = raw[1] & 0xFF;
            int b2 = raw[2] & 0xFF;
            int b3 = raw[3] & 0xFF;
            int b4 = raw[4] & 0xFF;
            int b5 = raw[5] & 0xFF;
            int b6 = raw[6] & 0xFF;
            int b7 = raw[7] & 0xFF;
            if (b0 == 0x20 && b1 == 0x01 && b2 == 0x00 && b3 == 0x02 && b4 == 0x00 && b5 == 0x00) {
                return true; // 2001:2::/48
            }
            if (b0 == 0xFC && b1 == 0x00 && (b2 & 0xC0) == 0x00) {
                return true; // fc00::/18 (RFC 4193 L=0, standard sing-box/Mihomo IPv6 Fake-IP)
            }
            if (b0 == 0xFD && b1 == 0xFE && b2 == 0xDC && b3 == 0xBA
                && b4 == 0x98 && b5 == 0x76 && b6 == 0x00 && b7 == 0x00) {
                return true; // fdfe:dcba:9876::/64 (Clash/Mihomo/OpenClash/Box4 default IPv6 Fake-IP)
            }
            if (vpnActive && b0 == 0xFD) {
                return true; // fd00::/8 under active VPN
            }
            return false;
        }
        return false;
    }

    /**
     * Evaluates whether a DNS-resolved IP address must be blocked for SSRF protection.
     * Callers must only pass {@code allowFakeIp = true} for domain-name HTTPS requests (never bare IP literals).
     */
    public static boolean isBlockedResolvedAddress(InetAddress address, boolean allowFakeIp, boolean vpnActive) {
        if (address == null) return true;
        if (allowFakeIp && isFakeIpAddress(address, vpnActive)) return false;
        return isPrivateOrNonGlobalAddress(address);
    }

    /**
     * Filters DNS results to only SSRF-safe addresses (for OkHttp {@code Dns.lookup}).
     * Prevents dual-stack AdGuard/MosDNS AAAA zeroing ({@code ::} / {@code ::1}) or mixed side-router
     * responses from failing a host that still has valid IPv4/IPv6 addresses, without ever dialing a blocked IP.
     */
    public static List<InetAddress> filterAllowedAddresses(InetAddress[] addresses, boolean allowFakeIp, boolean vpnActive) {
        if (addresses == null || addresses.length == 0) return Collections.emptyList();
        List<InetAddress> allowed = new ArrayList<>(addresses.length);
        for (InetAddress address : addresses) {
            if (!isBlockedResolvedAddress(address, allowFakeIp, vpnActive)) {
                allowed.add(address);
            }
        }
        return Collections.unmodifiableList(allowed);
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

    /** Desired parallel connections per task, clamped to the supported 1-64 range. */
    public static int threads(android.content.Context context) {
        return Math.max(1, Math.min(64, preferences(context).getInt(THREADS, DEFAULT_THREADS)));
    }

    public static boolean wifiOnly(android.content.Context context) {
        return preferences(context).getBoolean(WIFI_ONLY, false);
    }

    public static int retryCount(android.content.Context context) {
        return Math.max(0, Math.min(16, preferences(context).getInt(RETRY_COUNT, DEFAULT_RETRY)));
    }

    public static boolean huggingFaceMirror(android.content.Context context) {
        return preferences(context).getBoolean(HUGGING_FACE_MIRROR, false);
    }

    public static boolean githubMirror(android.content.Context context) {
        return preferences(context).getBoolean(GITHUB_MIRROR, false);
    }

    public static boolean linuxMirror(android.content.Context context) {
        SharedPreferences preferences = preferences(context);
        return preferences.getBoolean(LINUX_MIRROR, "CN".equals(preferences.getString(DETECTED_COUNTRY, "")));
    }

    /** Rewrites only the official Hugging Face origin; repository paths and query parameters stay intact. */
    public static String mirrorHuggingFaceUrl(android.content.Context context, String value) {
        if (!huggingFaceMirror(context) || value == null) return value;
        return value.startsWith(HUGGING_FACE_ORIGIN + "/")
            ? HUGGING_FACE_MIRROR_ORIGIN + value.substring(HUGGING_FACE_ORIGIN.length())
            : value;
    }

    /** ghfast receives the complete, already policy-checked GitHub release URL as its path. */
    public static String mirrorGithubReleaseUrl(android.content.Context context, String value) {
        if (!githubMirror(context) || value == null) return value;
        return value.startsWith(GITHUB_ORIGIN) ? GITHUB_MIRROR_ORIGIN + value : value;
    }

    /** Uses a byte-identical Alpine mirror while preserving the pinned path and archive digest. */
    public static String mirrorAlpineUrl(android.content.Context context, String value) {
        return mirrorAlpineUrl(linuxMirror(context), value);
    }

    /** Uses TUNA's byte-identical Ubuntu cdimage mirror for pinned Ubuntu Base artifacts. */
    public static String mirrorUbuntuImageUrl(android.content.Context context, String value) {
        return mirrorUbuntuImageUrl(linuxMirror(context), value);
    }

    public static String mirrorUbuntuImageUrl(boolean enabled, String value) {
        if (!enabled || value == null) return value;
        return value.startsWith(UBUNTU_CDIMAGE_ORIGIN)
            ? UBUNTU_CDIMAGE_MIRROR_ORIGIN + value.substring(UBUNTU_CDIMAGE_ORIGIN.length())
            : value;
    }

    static String mirrorAlpineUrl(boolean enabled, String value) {
        if (!enabled || value == null) return value;
        return value.startsWith(ALPINE_ORIGIN + "/")
            ? ALPINE_MIRROR_ORIGIN + value.substring(ALPINE_ORIGIN.length())
            : value;
    }

    public static String androidCommandlineToolsUrl(android.content.Context context) {
        return linuxMirror(context) ? ANDROID_COMMANDLINE_TOOLS_MIRROR : ANDROID_COMMANDLINE_TOOLS;
    }

    public static String officialAndroidCommandlineToolsUrl() {
        return ANDROID_COMMANDLINE_TOOLS;
    }

    /** Every persistent downloader uses this exact network/storage policy. */
    public static Constraints constraints(Context context) {
        return new Constraints.Builder()
            .setRequiredNetworkType(wifiOnly(context) ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresStorageNotLow(true)
            .build();
    }

    @PluginMethod
    public void getSettings(PluginCall call) {
        call.resolve(settings(getContext()));
    }

    private static JSObject settings(android.content.Context context) {
        JSObject result = new JSObject();
        result.put("proxy", proxy(context));
        result.put("threads", threads(context));
        result.put("wifiOnly", wifiOnly(context));
        result.put("retryCount", retryCount(context));
        result.put("huggingFaceMirror", huggingFaceMirror(context));
        result.put("githubMirror", githubMirror(context));
        result.put("linuxMirror", linuxMirror(context));
        result.put("regionInitialized", preferences(context).getBoolean(REGION_INITIALIZED, false));
        result.put("detectedCountry", preferences(context).getString(DETECTED_COUNTRY, ""));
        return result;
    }

    /** Pure-JVM rule: do not lock non-CN regionInitialized=true when first launch runs over a VPN or proxy. */
    static boolean shouldPersistRegionInitialization(String detectedCountry, boolean vpnOrProxyActive) {
        if (vpnOrProxyActive && !"CN".equalsIgnoreCase(detectedCountry)) {
            return false;
        }
        return detectedCountry != null && !detectedCountry.isBlank();
    }

    /** Applies regional defaults once, and never overwrites a user's saved mirror choices. */
    @PluginMethod
    public void initializeRegionalDefaults(PluginCall call) {
        if (preferences(getContext()).getBoolean(REGION_INITIALIZED, false)) {
            call.resolve(settings(getContext()));
            return;
        }
        final Context appContext = getContext().getApplicationContext();
        regionExecutor.submit(() -> {
            try {
                boolean vpnOrProxyActive = isVpnTransportActive(appContext)
                    || hasActiveProxy(appContext, new URL(COUNTRY_TRACE_URL));
                String country = detectCountry();
                if (!shouldPersistRegionInitialization(country, vpnOrProxyActive)) {
                    // First launch ran through a VPN/proxy (e.g. Clash JP/SG exit): do not permanently
                    // lock regionInitialized=true with mirrors disabled so turning VPN off still detects CN.
                    call.resolve(settings(appContext));
                    return;
                }
                boolean mainlandChina = "CN".equals(country);
                boolean saved = preferences(appContext).edit()
                    .putBoolean(HUGGING_FACE_MIRROR, mainlandChina)
                    .putBoolean(GITHUB_MIRROR, mainlandChina)
                    .putBoolean(LINUX_MIRROR, mainlandChina)
                    .putBoolean(REGION_INITIALIZED, true)
                    .putString(DETECTED_COUNTRY, country)
                    .commit();
                if (!saved) throw new IllegalStateException("download_region_defaults_save_failed");
                call.resolve(settings(appContext));
            } catch (Exception error) {
                // A network failure is non-fatal and remains retryable on the next app launch.
                call.resolve(settings(appContext));
            }
        });
    }

    @PluginMethod
    public void list(PluginCall call) {
        call.resolve(new JSObject().put("tasks", DownloadTaskStore.list(getContext())));
    }

    @PluginMethod
    public void networkStatus(PluginCall call) {
        ConnectivityManager manager = getContext().getSystemService(ConnectivityManager.class);
        Network network = manager == null ? null : manager.getActiveNetwork();
        NetworkCapabilities capabilities = network == null || manager == null ? null : manager.getNetworkCapabilities(network);
        boolean connected = capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        boolean wifi = connected && capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI);
        call.resolve(new JSObject()
            .put("connected", connected)
            .put("wifi", wifi)
            .put("metered", connected && manager.isActiveNetworkMetered()));
    }

    /** Probes public HTTPS metadata natively so CORS and content encoding cannot alter its size. */
    @PluginMethod
    public void probe(PluginCall call) {
        String url = call.getString("url", "").trim();
        long maximumBytes = NativeCallValues.getLong(call, "maximumBytes", GenericDownloadWorker.MAX_BYTES);
        // Network I/O must not run on the Capacitor bridge thread.
        new Thread(() -> {
            try {
                GenericDownloadWorker.ProbeResult result = GenericDownloadWorker.probe(getContext(), url, maximumBytes);
                call.resolve(new JSObject().put("url", result.url()).put("size", result.size()));
            } catch (Exception error) {
                call.reject(safe(error), error);
            }
        }, "yachiyo-download-probe").start();
    }

    /** Enqueues a bounded generic download for plugins, Skills, themes, and other app-owned assets. */
    @PluginMethod
    public void enqueue(PluginCall call) {
        try {
            String id = requireId(call.getString("id"));
            String kind = call.getString("kind", "resource");
            String title = call.getString("title", "下载任务").trim();
            String url = call.getString("url", "").trim();
            String digest = call.getString("expectedSha256", "").trim().toLowerCase();
            long expectedSize = NativeCallValues.getLong(call, "expectedSize", 0L);
            if (!kind.matches("[a-z0-9._-]{1,32}")) throw new IllegalArgumentException("download_kind_invalid");
            if (title.isEmpty() || title.length() > 120) throw new IllegalArgumentException("download_title_invalid");
            if (expectedSize <= 0 || expectedSize > GenericDownloadWorker.MAX_BYTES) throw new IllegalArgumentException("download_size_invalid");
            if (!digest.isEmpty() && !digest.matches("[a-f0-9]{64}")) throw new IllegalArgumentException("download_digest_invalid");
            GenericDownloadWorker.requireHttpsSyntax(url);
            JSONObject request = new JSONObject().put("id", id).put("kind", kind).put("title", title)
                .put("url", url).put("expectedSize", expectedSize).put("expectedSha256", digest);
            JSONObject existingRequest = GenericDownloadStore.get(getContext(), id);
            if (existingRequest != null && !GenericDownloadStore.sameRequest(existingRequest, request)) {
                throw new IllegalArgumentException("download_task_id_conflict");
            }
            JSONObject existingTask = DownloadTaskStore.get(getContext(), id);
            if (existingRequest != null && existingTask != null) {
                String existingStatus = existingTask.optString("status", "");
                File existingArtifact = GenericDownloadWorker.artifact(getContext(), id);
                boolean completedArtifact = "completed".equals(existingStatus)
                    && existingArtifact.isFile() && existingArtifact.length() == expectedSize;
                if (completedArtifact || "queued".equals(existingStatus) || "downloading".equals(existingStatus) || "paused".equals(existingStatus)) {
                    DownloadTaskStore.updateGeneric(
                        getContext(), id, kind, title, existingStatus,
                        existingTask.optLong("bytesDownloaded", 0), expectedSize,
                        existingTask.optLong("bytesPerSecond", 0), existingTask.optString("error", null)
                    );
                    call.resolve(new JSObject().put("accepted", true).put("reused", true).put("id", id));
                    return;
                }
            }
            GenericDownloadStore.save(getContext(), request);
            long resumable = DownloadTransfer.resumableBytes(GenericDownloadWorker.artifact(getContext(), id), expectedSize);
            DownloadTaskStore.updateGeneric(getContext(), id, kind, title, "queued", resumable, expectedSize, 0, null);
            GenericDownloadWorker.enqueue(getContext(), id);
            call.resolve(new JSObject().put("accepted", true).put("id", id));
        } catch (Exception error) {
            call.reject(safe(error), error);
        }
    }

    @PluginMethod public void pause(PluginCall call) { control(call, "paused", false); }
    @PluginMethod public void resume(PluginCall call) { control(call, "queued", false); }
    @PluginMethod public void cancel(PluginCall call) { control(call, "cancelled", true); }

    private void control(PluginCall call, String status, boolean discard) {
        try {
            String id = requireId(call.getString("id"));
            if (GenericDownloadStore.get(getContext(), id) == null) throw new IllegalArgumentException("download_task_not_generic");
            DownloadTaskStore.transition(getContext(), id, status);
            if ("queued".equals(status)) GenericDownloadWorker.enqueue(getContext(), id);
            else WorkManager.getInstance(getContext()).cancelUniqueWork(GenericDownloadWorker.workName(id));
            if (discard) {
                DownloadTransfer.discard(GenericDownloadWorker.artifact(getContext(), id));
                GenericDownloadStore.remove(getContext(), id);
                DownloadTaskStore.releaseGenericPayload(getContext(), id);
            }
            if (!"queued".equals(status)) DownloadNotifications.cancel(getContext(), id);
            call.resolve(new JSObject().put("accepted", true).put("id", id));
        } catch (Exception error) {
            call.reject(safe(error), error);
        }
    }

    /** Reads a completed artifact in bounded Base64 chunks, avoiding a single huge Capacitor bridge value. */
    @PluginMethod
    public void readCompleted(PluginCall call) {
        try {
            String id = requireId(call.getString("id"));
            if (!"completed".equals(DownloadTaskStore.status(getContext(), id))) throw new IllegalStateException("download_not_completed");
            File file = GenericDownloadWorker.artifact(getContext(), id);
            if (!file.isFile()) throw new IllegalStateException("download_artifact_missing");
            long offset = Math.max(0L, NativeCallValues.getLong(call, "offset", 0L));
            int length = Math.max(1, Math.min(READ_CHUNK_MAX, call.getInt("length", READ_CHUNK_MAX)));
            if (offset > file.length()) throw new IllegalArgumentException("download_read_offset_invalid");
            int count = (int) Math.min(length, file.length() - offset);
            byte[] bytes = new byte[count];
            try (RandomAccessFile input = new RandomAccessFile(file, "r")) {
                input.seek(offset);
                input.readFully(bytes);
            }
            call.resolve(new JSObject().put("data", Base64.getEncoder().encodeToString(bytes)).put("offset", offset)
                .put("bytesRead", count).put("total", file.length()).put("done", offset + count >= file.length()));
        } catch (Exception error) {
            call.reject(safe(error), error);
        }
    }

    @PluginMethod
    public void removeArtifact(PluginCall call) {
        try {
            String id = requireId(call.getString("id"));
            boolean keepRecord = Boolean.TRUE.equals(call.getBoolean("keepRecord", false));
            WorkManager.getInstance(getContext()).cancelUniqueWork(GenericDownloadWorker.workName(id));
            DownloadTransfer.discard(GenericDownloadWorker.artifact(getContext(), id));
            GenericDownloadStore.remove(getContext(), id);
            DownloadTaskStore.releaseGenericPayload(getContext(), id);
            if (!keepRecord) DownloadTaskStore.remove(getContext(), id);
            if (keepRecord) DownloadNotifications.cancel(getContext(), id);
            else DownloadNotifications.cancelAndRelease(getContext(), id);
            call.resolve();
        } catch (Exception error) {
            call.reject(safe(error), error);
        }
    }

    @PluginMethod
    public void saveSettings(PluginCall call) {
        String proxy = call.getString("proxy", "").trim();
        int threads = Math.max(1, Math.min(64, call.getInt("threads", DEFAULT_THREADS)));
        int retryCount = Math.max(0, Math.min(16, call.getInt("retryCount", DEFAULT_RETRY)));
        boolean wifiOnly = Boolean.TRUE.equals(call.getBoolean("wifiOnly", false));
        boolean huggingFaceMirror = Boolean.TRUE.equals(call.getBoolean("huggingFaceMirror", huggingFaceMirror(getContext())));
        boolean githubMirror = Boolean.TRUE.equals(call.getBoolean("githubMirror", githubMirror(getContext())));
        boolean linuxMirror = Boolean.TRUE.equals(call.getBoolean("linuxMirror", linuxMirror(getContext())));
        if (!proxy.isEmpty() && !isValidProxy(proxy)) {
            call.reject("download_proxy_invalid");
            return;
        }
        boolean previousWifiOnly = wifiOnly(getContext());
        boolean previousGithubMirror = githubMirror(getContext());
        boolean saved = preferences(getContext()).edit()
            .putString(PROXY, proxy)
            .putInt(THREADS, threads)
            .putInt(RETRY_COUNT, retryCount)
            .putBoolean(WIFI_ONLY, wifiOnly)
            .putBoolean(HUGGING_FACE_MIRROR, huggingFaceMirror)
            .putBoolean(GITHUB_MIRROR, githubMirror)
            .putBoolean(LINUX_MIRROR, linuxMirror)
            .putBoolean(REGION_INITIALIZED, true)
            .commit();
        if (!saved) {
            call.reject("download_settings_save_failed");
            return;
        }
        if (previousGithubMirror != githubMirror) {
            io.github.yachiyoclaw.update.YachiyoUpdatePlugin.syncFromGlobalGithubMirror(getContext(), githubMirror);
        }
        if (previousWifiOnly != wifiOnly) {
            try {
                GenericDownloadWorker.reapplyActiveDownloadConstraints(getContext());
                io.github.yachiyoclaw.model.YachiyoModelManagerPlugin.reapplyActiveDownloadConstraints(getContext());
                io.github.yachiyoclaw.update.YachiyoUpdatePlugin.reapplyActiveDownloadConstraints(getContext());
                io.github.yachiyoclaw.sandbox.YachiyoSandboxDownloadWorker.reapplyActiveDownloadConstraints(getContext());
            } catch (RuntimeException error) {
                call.reject("download_constraints_reapply_failed", error);
                return;
            }
        }
        call.resolve(settings(getContext()));
    }

    /**
     * Validates app proxy URLs. Supports {@code http://}, {@code socks5://}, and {@code socks://};
     * rejects {@code https://} because Java/OkHttp {@link Proxy.Type#HTTP} speaks plaintext CONNECT
     * rather than TLS-to-proxy.
     */
    public static boolean isValidProxy(String value) {
        try {
            URI uri = new URI(value);
            String scheme = uri.getScheme();
            int port = uri.getPort();
            boolean validScheme = "http".equalsIgnoreCase(scheme)
                || "socks5".equalsIgnoreCase(scheme)
                || "socks".equalsIgnoreCase(scheme);
            return validScheme
                && uri.getHost() != null
                && !uri.getHost().isBlank()
                && uri.getRawUserInfo() == null
                && (uri.getRawPath() == null || uri.getRawPath().isEmpty())
                && uri.getRawQuery() == null
                && uri.getRawFragment() == null
                && (port == -1 || (port > 0 && port <= 65535));
        } catch (Exception ignored) {
            return false;
        }
    }

    private String detectCountry() throws Exception {
        URL traceUrl = new URL(COUNTRY_TRACE_URL);
        Proxy activeProxy = resolveProxy(getContext(), traceUrl);
        HttpURLConnection connection = openConnection(traceUrl, activeProxy);
        connection.setConnectTimeout(5_000);
        connection.setReadTimeout(5_000);
        connection.setRequestProperty("Accept-Encoding", "identity");
        connection.setRequestProperty("User-Agent", "Yachiyo-Claw-Android-Region-Setup");
        try {
            if (connection.getResponseCode() != 200) throw new IllegalStateException("download_region_detection_failed");
            try (InputStream input = new BufferedInputStream(connection.getInputStream());
                 ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[1024];
                int read;
                while ((read = input.read(buffer)) >= 0) {
                    if (output.size() + read > COUNTRY_RESPONSE_MAX) throw new IllegalStateException("download_region_response_too_large");
                    output.write(buffer, 0, read);
                }
                String country = parseTraceCountry(output.toString(StandardCharsets.UTF_8));
                if (country.isEmpty()) throw new IllegalStateException("download_region_missing_country");
                return country;
            }
        } finally {
            connection.disconnect();
        }
    }

    static String parseTraceCountry(String trace) {
        if (trace == null) return "";
        for (String line : trace.split("\\r?\\n")) {
            if (!line.startsWith("loc=")) continue;
            String country = line.substring(4).trim().toUpperCase(Locale.ROOT);
            return country.matches("[A-Z]{2}") ? country : "";
        }
        return "";
    }

    /** Remove a terminal task row from the unified index (does not touch in-flight work). */
    @PluginMethod
    public void remove(PluginCall call) {
        try {
            String id = requireId(call.getString("id"));
            JSONObject task = DownloadTaskStore.get(getContext(), id);
            if (task == null) throw new IllegalArgumentException("download_task_not_found");
            if (!DownloadTaskStore.isTerminal(task.optString("status"))) {
                throw new IllegalStateException("download_task_not_terminal");
            }
            // This only removes unified history. Model files and their runtime registry stay intact.
            DownloadTaskStore.remove(getContext(), id);
            if (DownloadTaskStore.get(getContext(), id) != null) throw new IllegalStateException("download_task_remove_rejected");
            DownloadNotifications.cancelAndRelease(getContext(), id);
            call.resolve(new JSObject().put("tasks", DownloadTaskStore.list(getContext())));
        } catch (Exception error) {
            call.reject(safe(error), error);
        }
    }

    /** Returns and clears any pending navigation requested by a notification tap. */
    @PluginMethod
    public void consumePendingRoute(PluginCall call) {
        android.content.SharedPreferences prefs = getContext().getSharedPreferences(NAV_PREFS, android.content.Context.MODE_PRIVATE);
        String route = prefs.getString(PENDING_ROUTE, "");
        if (route != null && !route.isEmpty()) prefs.edit().remove(PENDING_ROUTE).apply();
        call.resolve(new JSObject().put("route", route == null ? "" : route));
    }

    /** Called by MainActivity when a notification intent arrives while the WebView is already active. */
    public void emitPendingRoute(String route) {
        notifyListeners("route", new JSObject().put("route", route), true);
    }

    private static String requireId(String value) {
        if (value == null || !value.matches("[A-Za-z0-9._-]{1,100}")) throw new IllegalArgumentException("download_task_id_invalid");
        return value;
    }

    private static String safe(Exception error) {
        String value = error.getMessage();
        return value != null && value.matches("[A-Za-z0-9._-]{1,120}") ? value : "download_request_failed";
    }

    @Override
    protected void handleOnDestroy() {
        regionExecutor.shutdownNow();
        super.handleOnDestroy();
    }
}
