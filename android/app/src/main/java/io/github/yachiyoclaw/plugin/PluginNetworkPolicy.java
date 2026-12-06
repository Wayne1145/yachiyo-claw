package io.github.yachiyoclaw.plugin;

import android.content.Context;
import io.github.yachiyoclaw.rustcore.RustCallResult;
import io.github.yachiyoclaw.rustcore.RustCoreRuntime;
import java.net.InetAddress;
import java.net.URI;
import java.util.HashSet;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/** Native-side SSRF boundary for third-party plugin egress. */
final class PluginNetworkPolicy {
    private PluginNetworkPolicy() {}

    interface AddressResolver {
        InetAddress[] resolve(String host) throws Exception;
    }

    static final class ResolvedUri {
        final URI uri;
        final List<InetAddress> addresses;

        ResolvedUri(URI uri, List<InetAddress> addresses) {
            this.uri = uri;
            this.addresses = Collections.unmodifiableList(addresses);
        }
    }

    static URI requireAllowedPublicHttps(String value, List<String> allowedDomains) throws Exception {
        return resolveAllowedPublicHttps(value, allowedDomains).uri;
    }

    /**
     * Validates a URL against Rust Core's unified SSRF policy engine (`validateUrlSsrf`)
     * when `libyachiyo_core.so` is loaded, transparently falling back to pure-Java HTTPS +
     * public IP validation when native Rust Core is unavailable (e.g. host JVM unit tests).
     */
    static URI validateWithRustCore(Context context, String value, boolean allowPrivateLan) throws Exception {
        return validateWithRustCore(context, value, allowPrivateLan, InetAddress::getAllByName);
    }

    static URI validateWithRustCore(
        Context context,
        String value,
        boolean allowPrivateLan,
        AddressResolver fallbackResolver
    ) throws Exception {
        URI uri = requireValidHttpsUri(value);
        if (context != null && RustCoreRuntime.isNativeLibraryAvailable()) {
            RustCoreRuntime runtime = RustCoreRuntime.getInstance(context);
            if (runtime.isAvailable()) {
                RustCallResult result = runtime.validateUrlSsrf(buildRustSsrfRequestJson(value, allowPrivateLan));
                URI evaluated = evaluateRustSsrfResult(uri, result);
                if (evaluated != null) {
                    return evaluated;
                }
            }
        }
        return validateUriWithFallbackResolver(uri, allowPrivateLan, fallbackResolver);
    }

    static URI evaluateRustSsrfResult(URI uri, RustCallResult result) {
        if (result == null) return null;
        if (!result.getOk()) {
            String code = result.getErrorCode();
            if ("ssrf_blocked".equals(code) || "policy_denied".equals(code)) {
                throw new SecurityException("plugin_network_private_address_denied");
            }
            if ("invalid_argument".equals(code)) {
                throw new SecurityException("plugin_network_invalid_url");
            }
            return null;
        }
        String dataJson = result.getDataJson();
        if (dataJson == null || dataJson.isBlank()) {
            return null;
        }
        Boolean allowed = parseJsonBooleanField(dataJson, "allowed");
        if (Boolean.FALSE.equals(allowed)) {
            throw new SecurityException("plugin_network_private_address_denied");
        }
        if (Boolean.TRUE.equals(allowed)) {
            return uri;
        }
        return null;
    }

    static String buildRustSsrfRequestJson(String url, boolean allowPrivateLan) {
        return "{\"url\":\"" + escapeJson(url) + "\",\"policy\":{\"allowLocalhost\":false,\"allowPrivateLan\":"
            + allowPrivateLan + ",\"allowHttp\":false,\"allowedHosts\":[]}}";
    }

    private static URI requireValidHttpsUri(String value) throws Exception {
        if (value == null || value.isBlank()) {
            throw new SecurityException("plugin_network_invalid_url");
        }
        URI uri;
        try {
            uri = new URI(value);
        } catch (Exception error) {
            throw new SecurityException("plugin_network_invalid_url");
        }
        String host = uri.getHost();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || host.isBlank() || uri.getRawUserInfo() != null) {
            throw new SecurityException("plugin_network_invalid_url");
        }
        return uri;
    }

    private static URI validateUriWithFallbackResolver(
        URI uri,
        boolean allowPrivateLan,
        AddressResolver resolver
    ) throws Exception {
        InetAddress[] resolved = resolver.resolve(uri.getHost());
        if (resolved == null || resolved.length == 0) {
            throw new SecurityException("plugin_network_dns_empty");
        }
        if (!allowPrivateLan) {
            for (InetAddress address : resolved) {
                if (!isPublicAddress(address)) {
                    throw new SecurityException("plugin_network_private_address_denied");
                }
            }
        }
        return uri;
    }

    private static Boolean parseJsonBooleanField(String json, String fieldName) {
        String key = "\"" + fieldName + "\"";
        int keyIndex = json.indexOf(key);
        if (keyIndex < 0) return null;
        int colon = json.indexOf(':', keyIndex + key.length());
        if (colon < 0) return null;
        int index = colon + 1;
        while (index < json.length() && Character.isWhitespace(json.charAt(index))) index++;
        if (json.startsWith("true", index)) return Boolean.TRUE;
        if (json.startsWith("false", index)) return Boolean.FALSE;
        return null;
    }

    private static String escapeJson(String value) {
        StringBuilder sb = new StringBuilder(value.length() + 16);
        for (int index = 0; index < value.length(); index++) {
            char ch = value.charAt(index);
            switch (ch) {
                case '"' -> sb.append("\\\"");
                case '\\' -> sb.append("\\\\");
                case '\b' -> sb.append("\\b");
                case '\f' -> sb.append("\\f");
                case '\n' -> sb.append("\\n");
                case '\r' -> sb.append("\\r");
                case '\t' -> sb.append("\\t");
                default -> {
                    if (ch < 0x20) sb.append(String.format(Locale.ROOT, "\\u%04x", (int) ch));
                    else sb.append(ch);
                }
            }
        }
        return sb.toString();
    }

    static ResolvedUri resolveAllowedPublicHttps(String value, List<String> allowedDomains) throws Exception {
        return resolveAllowedPublicHttps(value, allowedDomains, InetAddress::getAllByName);
    }

    static ResolvedUri resolveAllowedPublicHttps(
        String value,
        List<String> allowedDomains,
        AddressResolver resolver
    ) throws Exception {
        URI uri = new URI(value);
        String host = uri.getHost();
        if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || host.isBlank() || uri.getRawUserInfo() != null) {
            throw new SecurityException("plugin_network_invalid_url");
        }
        String normalized = host.toLowerCase(Locale.ROOT);
        Set<String> allowed = new HashSet<>();
        for (String domain : allowedDomains) if (domain != null) allowed.add(domain.trim().toLowerCase(Locale.ROOT));
        if (!allowed.contains(normalized)) throw new SecurityException("plugin_network_domain_denied");
        InetAddress[] resolved = resolver.resolve(host);
        if (resolved.length == 0) throw new SecurityException("plugin_network_dns_empty");
        for (InetAddress address : resolved) {
            if (!isPublicAddress(address)) throw new SecurityException("plugin_network_private_address_denied");
        }
        return new ResolvedUri(uri, Arrays.asList(resolved.clone()));
    }

    static boolean isPublicAddress(InetAddress address) {
        byte[] raw = address.getAddress();
        boolean uniqueLocalV6 = raw.length == 16 && (raw[0] & 0xfe) == 0xfc;
        boolean mappedV4 = raw.length == 16;
        if (mappedV4) {
            for (int index = 0; index < 10; index++) mappedV4 &= raw[index] == 0;
            mappedV4 &= (raw[10] & 0xff) == 0xff && (raw[11] & 0xff) == 0xff;
        }
        boolean specialV4 = raw.length == 4 ? isSpecialV4(raw, 0) : mappedV4 && isSpecialV4(raw, 12);
        return !uniqueLocalV6
            && !specialV4
            && !address.isAnyLocalAddress()
            && !address.isLoopbackAddress()
            && !address.isLinkLocalAddress()
            && !address.isSiteLocalAddress()
            && !address.isMulticastAddress();
    }

    private static boolean isSpecialV4(byte[] raw, int offset) {
        int first = raw[offset] & 0xff;
        int second = raw[offset + 1] & 0xff;
        return first == 0 ||
            first == 10 ||
            first == 127 ||
            first >= 224 ||
            (first == 100 && second >= 64 && second <= 127) ||
            (first == 169 && second == 254) ||
            (first == 172 && second >= 16 && second <= 31) ||
            (first == 192 && second == 168) ||
            (first == 198 && (second == 18 || second == 19));
    }
}
