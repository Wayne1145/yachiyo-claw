//! Single authoritative SSRF protection engine for Yachiyo Claw.
//!
//! Unifies the previously duplicated SSRF policies across:
//! - `src/renderer/mobile/mcp-http-service.ts`
//! - `android/.../plugin/PluginNetworkPolicy.java`
//! - `android/.../scheduler/HeadlessAgentRuntime.java`
//!
//! Key guarantees:
//! - Blocks loopback (`127.0.0.0/8`, `::1`, `localhost`, `*.localhost`), RFC1918 private IPv4,
//!   link-local & cloud metadata (`169.254.0.0/16`, `fe80::/10`, `metadata.google.internal`),
//!   IPv6 ULA (`fc00::/7`), IPv4-mapped IPv6 (`::ffff:*`), CGNAT (`100.64.0.0/10`),
//!   zero/unspecified network (`0.0.0.0/8`, `::`), multicast/reserved ranges, embedded credentials,
//!   and unsafe schemes (`file:`, `ftp:`, `gopher:`, etc.).
//! - NEVER false-blocks public domains starting with hex-like prefixes (`feature.*`,
//!   `feedback.*`, `fcm.*`, `fd.*`, `fe80.example.com`) because classification distinguishes
//!   parsed IP literals from DNS domain names via WHATWG `url::Host`.
//! - Supports DNS resolution validation & IP pinning to defeat DNS rebinding TOCTOU, as well as
//!   redirect-target re-validation.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use url::{Host, Url};
use yachiyo_types::net::{SsrfCheckResult, SsrfPolicy};
use yachiyo_types::{YachiyoError, YachiyoResult};

/// Granular classification of an IPv4 or IPv6 address for SSRF enforcement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IpClassification {
    /// Globally routable public address.
    Public,
    /// Loopback (`127.0.0.0/8`, `::1`, or mapped loopback).
    Loopback,
    /// Unspecified / "this network" (`0.0.0.0/8`, `::`).
    Unspecified,
    /// Private LAN (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`).
    PrivateLan,
    /// Link-local & cloud instance metadata (`169.254.0.0/16`, `fe80::/10`).
    LinkLocalMetadata,
    /// Carrier-grade NAT / shared address space (`100.64.0.0/10`, RFC 6598).
    Cgnat,
    /// Multicast, broadcast, documentation, benchmarking, or reserved special-purpose ranges.
    ReservedSpecial,
}

impl IpClassification {
    pub fn code(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Loopback => "ssrf_loopback_blocked",
            Self::Unspecified => "ssrf_zero_network_blocked",
            Self::PrivateLan => "ssrf_private_lan_blocked",
            Self::LinkLocalMetadata => "ssrf_link_local_metadata_blocked",
            Self::Cgnat => "ssrf_cgnat_blocked",
            Self::ReservedSpecial => "ssrf_reserved_address_blocked",
        }
    }

    pub fn reason(self) -> &'static str {
        match self {
            Self::Public => "public address",
            Self::Loopback => "loopback address is blocked by SSRF policy",
            Self::Unspecified => "unspecified/zero-network address is blocked by SSRF policy",
            Self::PrivateLan => "private LAN / ULA address is blocked by SSRF policy",
            Self::LinkLocalMetadata => "link-local / cloud metadata address is blocked by SSRF policy",
            Self::Cgnat => "CGNAT shared address space (100.64.0.0/10) is blocked by SSRF policy",
            Self::ReservedSpecial => "reserved/multicast/special-use IP range is blocked by SSRF policy",
        }
    }
}

/// Structured SSRF rejection details.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SsrfViolation {
    pub code: &'static str,
    pub reason: String,
}

/// A URL that has passed both lexical SSRF checks and (when unproxied) DNS resolution validation.
#[derive(Debug, Clone)]
pub struct ValidatedEndpoint {
    pub url: Url,
    pub host: String,
    pub port: u16,
    /// Non-empty when DNS resolution was performed and all resolved addresses passed SSRF policy.
    pub resolved_addrs: Vec<SocketAddr>,
}

/// Classify an IPv4 address for SSRF enforcement.
pub fn classify_ipv4(ip: Ipv4Addr) -> IpClassification {
    let [a, b, c, _d] = ip.octets();

    // 0.0.0.0/8 ("This host on this network", RFC 1122 / RFC 6890)
    if a == 0 {
        return IpClassification::Unspecified;
    }
    // 127.0.0.0/8 Loopback (RFC 1122)
    if a == 127 {
        return IpClassification::Loopback;
    }
    // 169.254.0.0/16 Link-local & AWS/GCP/Azure/Alibaba Cloud IMDS (169.254.169.254)
    if a == 169 && b == 254 {
        return IpClassification::LinkLocalMetadata;
    }
    // RFC 1918 Private-Use networks: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
    if a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168) {
        return IpClassification::PrivateLan;
    }
    // 100.64.0.0/10 Shared Address Space / CGNAT (RFC 6598)
    if a == 100 && (64..=127).contains(&b) {
        return IpClassification::Cgnat;
    }
    // Multicast (224.0.0.0/4) & Reserved / Broadcast (240.0.0.0/4 incl. 255.255.255.255)
    if a >= 224 {
        return IpClassification::ReservedSpecial;
    }
    // IETF Protocol Assignments (192.0.0.0/24) & TEST-NET-1 (192.0.2.0/24)
    if a == 192 && b == 0 && (c == 0 || c == 2) {
        return IpClassification::ReservedSpecial;
    }
    // Benchmarking (198.18.0.0/15) & TEST-NET-2 (198.51.100.0/24)
    if (a == 198 && (b == 18 || b == 19)) || (a == 198 && b == 51 && c == 100) {
        return IpClassification::ReservedSpecial;
    }
    // TEST-NET-3 (203.0.113.0/24)
    if a == 203 && b == 0 && c == 113 {
        return IpClassification::ReservedSpecial;
    }

    IpClassification::Public
}

/// Classify an IPv6 address (including `::ffff:` IPv4-mapped, NAT64, 6to4, ULA, and link-local).
pub fn classify_ipv6(ip: Ipv6Addr) -> IpClassification {
    if ip.is_unspecified() {
        return IpClassification::Unspecified;
    }
    if ip.is_loopback() {
        return IpClassification::Loopback;
    }

    // `::ffff:0:0/96` IPv4-mapped IPv6 addresses (RFC 4291)
    if let Some(v4) = ip.to_ipv4_mapped() {
        let mapped_class = classify_ipv4(v4);
        // Never treat IPv4-mapped addresses as public bypass vectors; preserve exact
        // classification for loopback/private/metadata/CGNAT/zero and block any remainder.
        return if mapped_class == IpClassification::Public {
            IpClassification::ReservedSpecial
        } else {
            mapped_class
        };
    }

    let segs = ip.segments();

    // Deprecated IPv4-compatible IPv6 `::/96` (other than `::` and `::1`, handled above)
    if segs[0..6] == [0, 0, 0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        let mapped_class = classify_ipv4(v4);
        return if mapped_class == IpClassification::Public {
            IpClassification::ReservedSpecial
        } else {
            mapped_class
        };
    }

    // RFC 2765 IPv4-translated `::ffff:0:0:0/96`
    if segs[0..6] == [0, 0, 0, 0, 0xffff, 0] {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        let mapped_class = classify_ipv4(v4);
        return if mapped_class == IpClassification::Public {
            IpClassification::ReservedSpecial
        } else {
            mapped_class
        };
    }

    // NAT64 well-known prefix `64:ff9b::/96` (RFC 6052)
    if segs[0..6] == [0x0064, 0xff9b, 0, 0, 0, 0] {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        let mapped_class = classify_ipv4(v4);
        if mapped_class != IpClassification::Public {
            return mapped_class;
        }
    }

    // NAT64 local-use prefix `64:ff9b:1::/48` (RFC 8215)
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001 {
        return IpClassification::PrivateLan;
    }

    // 6to4 prefix `2002::/16` (RFC 3056) embeds IPv4 in segments[1..=2]
    if segs[0] == 0x2002 {
        let v4 = Ipv4Addr::new(
            (segs[1] >> 8) as u8,
            (segs[1] & 0xff) as u8,
            (segs[2] >> 8) as u8,
            (segs[2] & 0xff) as u8,
        );
        let mapped_class = classify_ipv4(v4);
        if mapped_class != IpClassification::Public {
            return mapped_class;
        }
    }

    // Link-local unicast `fe80::/10`
    if (segs[0] & 0xffc0) == 0xfe80 {
        return IpClassification::LinkLocalMetadata;
    }
    // Deprecated site-local `fec0::/10`
    if (segs[0] & 0xffc0) == 0xfec0 {
        return IpClassification::ReservedSpecial;
    }
    // Unique Local Address (ULA) `fc00::/7` (`fc00::` - `fdff::`)
    if (segs[0] & 0xfe00) == 0xfc00 {
        return IpClassification::PrivateLan;
    }
    // Multicast `ff00::/8`
    if (segs[0] & 0xff00) == 0xff00 {
        return IpClassification::ReservedSpecial;
    }
    // Documentation `2001:db8::/32` (RFC 3849)
    if segs[0] == 0x2001 && segs[1] == 0x0db8 {
        return IpClassification::ReservedSpecial;
    }
    // Teredo `2001:0000::/32` (RFC 4380) & Benchmarking `2001:2::/48`
    if segs[0] == 0x2001 && (segs[1] == 0x0000 || (segs[1] == 0x0002 && segs[2] == 0x0000)) {
        return IpClassification::ReservedSpecial;
    }
    // Discard-only `100::/64` (RFC 6666)
    if segs[0..4] == [0x0100, 0, 0, 0] {
        return IpClassification::ReservedSpecial;
    }

    IpClassification::Public
}

/// Classify any IPv4 or IPv6 address.
pub fn classify_ip(ip: IpAddr) -> IpClassification {
    match ip {
        IpAddr::V4(v4) => classify_ipv4(v4),
        IpAddr::V6(v6) => classify_ipv6(v6),
    }
}

/// Check whether a single IP address is permitted under `policy`.
///
/// Link-local/metadata (`169.254.0.0/16`, `fe80::/10`), zero-network (`0.0.0.0/8`, `::`),
/// and reserved/multicast ranges are ALWAYS denied regardless of policy flags.
pub fn validate_ip_address(ip: IpAddr, policy: &SsrfPolicy) -> Result<(), SsrfViolation> {
    let class = classify_ip(ip);
    let allowed = match class {
        IpClassification::Public => true,
        IpClassification::Loopback => policy.allow_localhost,
        IpClassification::PrivateLan | IpClassification::Cgnat => policy.allow_private_lan,
        IpClassification::Unspecified
        | IpClassification::LinkLocalMetadata
        | IpClassification::ReservedSpecial => false,
    };

    if allowed {
        Ok(())
    } else {
        Err(SsrfViolation {
            code: class.code(),
            reason: format!("{} ({ip})", class.reason()),
        })
    }
}

/// Normalize a host string for comparison (lowercase, unbracketed, trailing dots stripped).
pub fn normalize_host_label(raw: &str) -> String {
    let trimmed = raw.trim();
    let unbracketed = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    unbracketed.trim_end_matches('.').to_ascii_lowercase()
}

fn host_matches_allowlist(host: &str, allowed_hosts: &[String]) -> bool {
    if allowed_hosts.is_empty() {
        return true;
    }
    let normalized_host = normalize_host_label(host);
    allowed_hosts.iter().any(|entry| {
        let pattern = normalize_host_label(entry);
        if pattern.is_empty() {
            return false;
        }
        if let Some(suffix) = pattern.strip_prefix("*.") {
            !suffix.is_empty()
                && normalized_host.len() > suffix.len()
                && normalized_host.ends_with(suffix)
                && normalized_host.as_bytes()[normalized_host.len() - suffix.len() - 1] == b'.'
        } else {
            normalized_host == pattern
        }
    })
}

fn is_loopback_hostname(normalized: &str) -> bool {
    normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized == "ip6-localhost"
        || normalized == "ip6-loopback"
}

fn is_cloud_metadata_hostname(normalized: &str) -> bool {
    normalized == "metadata.google.internal"
        || normalized == "metadata.goog"
        || normalized == "metadata"
        || normalized == "instance-data"
        || normalized == "instance-data.ec2.internal"
        || normalized == "metadata.azure.internal"
        || normalized == "metadata.tencentyun.com"
        || normalized == "metadata.packet.net"
}

fn is_private_lan_hostname(normalized: &str) -> bool {
    normalized.ends_with(".local")
        || normalized.ends_with(".internal")
        || normalized.ends_with(".home.arpa")
        || normalized.ends_with(".lan")
        || normalized.ends_with(".localdomain")
}

fn blocked_result(
    normalized_url: Option<String>,
    host: Option<String>,
    code: &str,
    reason: impl Into<String>,
) -> SsrfCheckResult {
    SsrfCheckResult {
        allowed: false,
        normalized_url,
        host,
        reason: Some(reason.into()),
        code: Some(code.to_string()),
    }
}

/// Authoritative lexical SSRF validation for a URL against an optional `SsrfPolicy`.
///
/// Defaults to strict public-HTTPS-only policy (`allow_localhost=false`,
/// `allow_private_lan=false`, `allow_http=false`, `allowed_hosts=[]`).
pub fn validate_url_ssrf(raw_url: &str, policy: Option<&SsrfPolicy>) -> SsrfCheckResult {
    let default_policy = SsrfPolicy::default();
    let policy = policy.unwrap_or(&default_policy);

    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return blocked_result(
            None,
            None,
            "invalid_url",
            "URL is empty or contains control characters",
        );
    }

    let parsed = match Url::parse(trimmed) {
        Ok(u) => u,
        Err(err) => {
            return blocked_result(
                None,
                None,
                "invalid_url",
                format!("URL failed to parse: {err}"),
            );
        }
    };

    let normalized_url = Some(parsed.as_str().to_string());

    // 1. Scheme policy
    match parsed.scheme() {
        "https" => {}
        "http" => {
            if !policy.allow_http {
                return blocked_result(
                    normalized_url,
                    parsed.host_str().map(normalize_host_label),
                    "https_required",
                    "plain HTTP is blocked unless policy.allowHttp is enabled",
                );
            }
        }
        other => {
            return blocked_result(
                normalized_url,
                parsed.host_str().map(normalize_host_label),
                "unsafe_scheme",
                format!("scheme '{other}' is not permitted by SSRF policy"),
            );
        }
    }

    // 2. Reject embedded credentials (`https://user:pass@host/...`)
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return blocked_result(
            normalized_url,
            parsed.host_str().map(normalize_host_label),
            "url_credentials_forbidden",
            "embedded URL credentials are forbidden by SSRF policy",
        );
    }

    // 3. Extract parsed host (WHATWG parser normalizes octal/decimal/hex IPv4 & IPv6 literals)
    let Some(host) = parsed.host() else {
        return blocked_result(
            normalized_url,
            None,
            "invalid_url",
            "URL is missing a host",
        );
    };

    let normalized_host = match &host {
        Host::Domain(d) => normalize_host_label(d),
        Host::Ipv4(v4) => v4.to_string(),
        Host::Ipv6(v6) => v6.to_string(),
    };
    if normalized_host.is_empty() {
        return blocked_result(
            normalized_url,
            None,
            "invalid_url",
            "URL host is empty after normalization",
        );
    }

    // 4. Optional host allowlist check
    if !host_matches_allowlist(&normalized_host, &policy.allowed_hosts) {
        return blocked_result(
            normalized_url,
            Some(normalized_host),
            "host_not_allowed",
            "host is not in SSRF policy allowedHosts list",
        );
    }

    // 5. IP literal vs DNS domain classification (ZERO false positives on `feature.*`/`feedback.*`/`fcm.*`)
    match host {
        Host::Ipv4(v4) => {
            if let Err(v) = validate_ip_address(IpAddr::V4(v4), policy) {
                return blocked_result(normalized_url, Some(normalized_host), v.code, v.reason);
            }
        }
        Host::Ipv6(v6) => {
            if let Err(v) = validate_ip_address(IpAddr::V6(v6), policy) {
                return blocked_result(normalized_url, Some(normalized_host), v.code, v.reason);
            }
        }
        Host::Domain(_) => {
            // Defensively handle trailing-dot IP literals if any parser bypassed Host::Ipv4/Ipv6
            if let Ok(ip) = normalized_host.parse::<IpAddr>() {
                if let Err(v) = validate_ip_address(ip, policy) {
                    return blocked_result(normalized_url, Some(normalized_host), v.code, v.reason);
                }
            } else if is_cloud_metadata_hostname(&normalized_host) {
                return blocked_result(
                    normalized_url,
                    Some(normalized_host),
                    "ssrf_metadata_blocked",
                    "cloud instance metadata hostname is blocked by SSRF policy",
                );
            } else if is_loopback_hostname(&normalized_host) {
                if !policy.allow_localhost {
                    return blocked_result(
                        normalized_url,
                        Some(normalized_host),
                        "ssrf_loopback_blocked",
                        "localhost / loopback hostname is blocked by SSRF policy",
                    );
                }
            } else if is_private_lan_hostname(&normalized_host) && !policy.allow_private_lan {
                return blocked_result(
                    normalized_url,
                    Some(normalized_host),
                    "ssrf_private_lan_blocked",
                    "local/internal domain suffix is blocked by SSRF policy",
                );
            }
        }
    }

    SsrfCheckResult {
        allowed: true,
        normalized_url,
        host: Some(normalized_host),
        reason: None,
        code: None,
    }
}

/// Convert `validate_url_ssrf` into a `YachiyoResult<Url>` for internal Rust callers.
pub fn enforce_url_ssrf(raw_url: &str, policy: Option<&SsrfPolicy>) -> YachiyoResult<Url> {
    let check = validate_url_ssrf(raw_url, policy);
    if !check.allowed {
        return Err(YachiyoError::SsrfBlocked {
            url: raw_url.to_string(),
            reason: check
                .reason
                .unwrap_or_else(|| check.code.unwrap_or_else(|| "ssrf_blocked".to_string())),
        });
    }
    let normalized = check.normalized_url.as_deref().unwrap_or(raw_url);
    Url::parse(normalized).map_err(|e| YachiyoError::InvalidArgument(format!("invalid_url: {e}")))
}

/// Validate a redirect `Location` target resolved relative to `current_url`.
pub fn validate_redirect_target(
    current_url: &Url,
    location: &str,
    policy: Option<&SsrfPolicy>,
) -> YachiyoResult<Url> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err(YachiyoError::Protocol("empty_redirect_location".into()));
    }
    let next = current_url
        .join(trimmed)
        .map_err(|e| YachiyoError::Protocol(format!("invalid_redirect_location: {e}")))?;
    enforce_url_ssrf(next.as_str(), policy)
}

/// Validate every resolved IP address returned by DNS for a target URL.
///
/// Rejects empty resolution sets and any resolution set containing even one disallowed IP
/// (prevents dual-record & DNS-rebinding SSRF attacks).
pub fn validate_resolved_ips(
    url: &str,
    addrs: &[IpAddr],
    policy: &SsrfPolicy,
) -> YachiyoResult<()> {
    if addrs.is_empty() {
        return Err(YachiyoError::Network(format!("dns_empty_resolution: {url}")));
    }
    for &ip in addrs {
        if let Err(violation) = validate_ip_address(ip, policy) {
            return Err(YachiyoError::SsrfBlocked {
                url: url.to_string(),
                reason: format!("resolved DNS target blocked: {}", violation.reason),
            });
        }
    }
    Ok(())
}

/// Perform full lexical SSRF validation + async DNS resolution check (when `resolve_dns` is true).
///
/// When `resolve_dns` is true and the host is a DNS domain name, every resolved address is
/// validated against `policy` and returned in `ValidatedEndpoint.resolved_addrs` so the HTTP
/// client can pin connections directly to the approved IPs.
pub async fn resolve_and_validate_url(
    raw_url: &str,
    policy: Option<&SsrfPolicy>,
    resolve_dns: bool,
) -> YachiyoResult<ValidatedEndpoint> {
    let default_policy = SsrfPolicy::default();
    let effective = policy.unwrap_or(&default_policy);
    let url = enforce_url_ssrf(raw_url, Some(effective))?;
    let port = url
        .port_or_known_default()
        .ok_or_else(|| YachiyoError::InvalidArgument("url_missing_port".into()))?;
    let host = url
        .host_str()
        .ok_or_else(|| YachiyoError::InvalidArgument("url_missing_host".into()))?
        .to_string();

    let resolved_addrs = if resolve_dns && matches!(url.host(), Some(Host::Domain(_))) {
        let lookup_host = host.trim_end_matches('.');
        let addrs: Vec<SocketAddr> = tokio::net::lookup_host((lookup_host, port))
            .await
            .map_err(|e| YachiyoError::Network(format!("dns_lookup_failed ({lookup_host}): {e}")))?
            .collect();
        let ips: Vec<IpAddr> = addrs.iter().map(SocketAddr::ip).collect();
        validate_resolved_ips(url.as_str(), &ips, effective)?;
        addrs
    } else {
        Vec::new()
    };

    Ok(ValidatedEndpoint {
        url,
        host,
        port,
        resolved_addrs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_loopback_private_metadata_ula_cgnat_zero_and_mapped_ipv6() {
        let blocked_urls = [
            "https://127.0.0.1/v1",
            "https://127.255.255.254/v1",
            "https://localhost/v1",
            "https://LOCALHOST./v1",
            "https://sub.localhost/v1",
            "https://[::1]/v1",
            "https://[0:0:0:0:0:0:0:1]/v1",
            "https://0.0.0.0/v1",
            "https://0.1.2.3/v1",
            "https://[::]/v1",
            "https://10.0.0.1/v1",
            "https://172.16.0.1/v1",
            "https://172.31.255.254/v1",
            "https://192.168.1.10/v1",
            "https://169.254.169.254/latest/meta-data/",
            "https://169.254.0.1/v1",
            "https://[fe80::1]/v1",
            "https://[febf::1]/v1",
            "https://[fc00::1]/v1",
            "https://[fd12:3456:789a::1]/v1",
            "https://[::ffff:127.0.0.1]/v1",
            "https://[::ffff:7f00:1]/v1",
            "https://[::ffff:169.254.169.254]/latest/meta-data/",
            "https://[::ffff:10.0.0.1]/v1",
            "https://[::ffff:192.168.1.1]/v1",
            "https://[::ffff:100.64.0.1]/v1",
            "https://[::ffff:0.0.0.0]/v1",
            "https://100.64.0.1/v1",
            "https://100.127.255.254/v1",
            "https://224.0.0.1/v1",
            "https://255.255.255.255/v1",
            "https://198.18.0.1/v1",
            "https://[2001:db8::1]/v1",
            "https://[64:ff9b::127.0.0.1]/v1",
            "https://[2002:7f00:0001::1]/v1",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://service.local/api",
            "https://app.internal/api",
            "https://2130706433/v1", // decimal 127.0.0.1
            "https://0x7f000001/v1", // hex 127.0.0.1
        ];

        for url in blocked_urls {
            let res = validate_url_ssrf(url, None);
            assert!(
                !res.allowed,
                "expected SSRF block for {url}, got allowed={:?}",
                res
            );
            assert!(res.code.is_some(), "missing error code for {url}");
        }
    }

    #[test]
    fn blocks_unsafe_schemes_plain_http_and_embedded_credentials() {
        for url in [
            "http://example.com/api",
            "file:///etc/passwd",
            "ftp://example.com/file",
            "gopher://127.0.0.1:6379/_INFO",
            "javascript:alert(1)",
            "data:text/plain;base64,SGVsbG8=",
            "https://user:pass@api.example.com/v1",
            "https://token@api.example.com/v1",
            "",
            "https://api.example.com/\r\nX-Injected: 1",
        ] {
            let res = validate_url_ssrf(url, None);
            assert!(!res.allowed, "expected block for {url}");
        }
    }

    #[test]
    fn never_false_blocks_public_hex_prefix_domains() {
        let public_urls = [
            "https://feature.example.com/mcp",
            "https://feedback.example.com/api/v1",
            "https://fcm.googleapis.com/fcm/send",
            "https://fd.example.org/mcp",
            "https://fe80.example.com/status",
            "https://fc00.cloud.example.net/health",
            "https://172.32.0.1/public",
            "https://100.128.0.1/public",
            "https://8.8.8.8/dns-query",
            "https://[2606:4700:4700::1111]/dns-query",
            "https://api.openai.com/v1/responses",
            "https://chatgpt.com/backend-api/codex/responses",
        ];

        for url in public_urls {
            let res = validate_url_ssrf(url, None);
            assert!(
                res.allowed,
                "expected public URL {url} to be allowed, got {:?}",
                res
            );
        }
    }

    #[test]
    fn respects_policy_flags_while_always_blocking_metadata_and_zero_net() {
        let allow_local = SsrfPolicy {
            allow_localhost: true,
            allow_private_lan: false,
            allow_http: true,
            allowed_hosts: vec![],
        };
        assert!(validate_url_ssrf("http://127.0.0.1:8080/health", Some(&allow_local)).allowed);
        assert!(validate_url_ssrf("http://localhost:1455/auth/callback", Some(&allow_local)).allowed);
        assert!(validate_url_ssrf("http://[::1]:1455/auth/callback", Some(&allow_local)).allowed);
        assert!(!validate_url_ssrf("http://192.168.1.5/mcp", Some(&allow_local)).allowed);
        assert!(!validate_url_ssrf("http://169.254.169.254/latest", Some(&allow_local)).allowed);
        assert!(!validate_url_ssrf("http://0.0.0.0:8080/", Some(&allow_local)).allowed);

        let allow_lan = SsrfPolicy {
            allow_localhost: false,
            allow_private_lan: true,
            allow_http: false,
            allowed_hosts: vec![],
        };
        assert!(validate_url_ssrf("https://192.168.1.5/mcp", Some(&allow_lan)).allowed);
        assert!(validate_url_ssrf("https://10.0.0.42/mcp", Some(&allow_lan)).allowed);
        assert!(validate_url_ssrf("https://[fd00::1]/mcp", Some(&allow_lan)).allowed);
        assert!(validate_url_ssrf("https://100.64.1.2/mcp", Some(&allow_lan)).allowed);
        assert!(validate_url_ssrf("https://printer.local/api", Some(&allow_lan)).allowed);
        // Loopback, metadata, link-local, and zero-net remain blocked!
        assert!(!validate_url_ssrf("https://127.0.0.1/mcp", Some(&allow_lan)).allowed);
        assert!(!validate_url_ssrf("https://169.254.169.254/latest", Some(&allow_lan)).allowed);
        assert!(!validate_url_ssrf("https://[fe80::1]/mcp", Some(&allow_lan)).allowed);
        assert!(!validate_url_ssrf("https://metadata.google.internal/", Some(&allow_lan)).allowed);
        assert!(!validate_url_ssrf("https://0.0.0.0/", Some(&allow_lan)).allowed);
    }

    #[test]
    fn enforces_allowed_hosts_and_redirect_revalidation() {
        let strict = SsrfPolicy {
            allow_localhost: false,
            allow_private_lan: false,
            allow_http: false,
            allowed_hosts: vec!["api.openai.com".into(), "*.example.com".into()],
        };
        assert!(validate_url_ssrf("https://api.openai.com/v1/models", Some(&strict)).allowed);
        assert!(validate_url_ssrf("https://sub.example.com/v1", Some(&strict)).allowed);
        assert!(!validate_url_ssrf("https://evil-example.com/v1", Some(&strict)).allowed);
        assert!(!validate_url_ssrf("https://example.com/v1", Some(&strict)).allowed);

        let origin = Url::parse("https://api.openai.com/v1/responses").unwrap();
        assert!(validate_redirect_target(&origin, "/v1/models", Some(&strict)).is_ok());
        assert!(validate_redirect_target(
            &origin,
            "http://169.254.169.254/latest/meta-data/",
            None
        )
        .is_err());
        assert!(validate_redirect_target(&origin, "https://[::ffff:127.0.0.1]/admin", None).is_err());
    }

    #[test]
    fn rejects_dns_resolution_containing_any_private_address() {
        let policy = SsrfPolicy::default();
        assert!(validate_resolved_ips(
            "https://api.example.com/v1",
            &[IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))],
            &policy
        )
        .is_ok());
        assert!(validate_resolved_ips(
            "https://api.example.com/v1",
            &[
                IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8)),
                IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            ],
            &policy
        )
        .is_err());
        assert!(validate_resolved_ips("https://api.example.com/v1", &[], &policy).is_err());
    }
}
