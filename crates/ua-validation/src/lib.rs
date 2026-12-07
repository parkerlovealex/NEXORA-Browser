//! User Agent consistency validation (Phase 4.3c.3) — the authoritative
//! Rust mirror of `src/entities/profile/lib/uaConsistency.ts`. The two
//! implementations must agree exactly; both are tested against the shared
//! fixtures in `src/entities/profile/lib/ua-validation-fixtures.json`
//! (see `tests/fixtures.rs` in this crate).
//!
//! Pure and deterministic: no I/O, no network. The engine major is supplied
//! by the caller from trusted local runtime information — never from the
//! profile itself and never from an upstream manifest.
//!
//! iOS classification (Phase 5.4.2.2): on iOS every browser runs WebKit,
//! whatever its brand token says, so CriOS, EdgiOS and FxiOS user agents
//! classify as WebKit with their parsed version number preserved. An iOS
//! UA therefore draws F1 (laboratory/export only), never H2.

use serde::Serialize;
use serde_json::Value;

pub mod catalog;
pub mod classifier;
pub mod unified;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    pub code: &'static str,
    pub severity: Severity,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct ValidationInput {
    pub user_agent: String,
    pub client_hints: Option<Value>,
    pub ua_config: Option<Value>,
    /// The OS the profile claims: "windows" | "macos" | "linux" |
    /// "android" | "ios" (any surface label; normalized here).
    pub profile_os: Option<String>,
    /// Installed engine major from the trusted local runtime; None = unknown.
    pub engine_major: Option<u32>,
    pub screen: Option<(u32, u32)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedUa {
    pub family: Option<&'static str>, // "chromium" | "gecko" | "webkit"
    pub major: Option<u32>,
    pub platform: Option<&'static str>, // "windows" | "macos" | "linux" | "android" | "ios"
}

/// Leading integer of a version string ("158.0.0.0" → 158).
fn major_of(v: Option<&str>) -> Option<u32> {
    let s = v?;
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

/// First occurrence of any `prefix` in `ua`, returning the digits that
/// follow it — the hand-rolled equivalent of the TypeScript token regexes.
fn token_major(ua: &str, prefixes: &[&str]) -> Option<u32> {
    let mut best: Option<(usize, usize)> = None; // (byte index, prefix len)
    for p in prefixes {
        if let Some(idx) = ua.find(p) {
            if best.map_or(true, |(b, _)| idx < b) {
                best = Some((idx, p.len()));
            }
        }
    }
    let (idx, len) = best?;
    major_of(Some(&ua[idx + len..]))
}

fn has_token_with_digit(ua: &str, prefix: &str) -> bool {
    match ua.find(prefix) {
        Some(idx) => ua[idx + prefix.len()..].chars().next().map_or(false, |c| c.is_ascii_digit()),
        None => false,
    }
}

pub fn parse_user_agent(ua: &str) -> ParsedUa {
    let platform = if ua.contains("Windows NT") {
        Some("windows")
    } else if ua.contains("Android") {
        Some("android")
    } else if ua.contains("iPhone") || ua.contains("iPad") || ua.contains("iPod") {
        Some("ios")
    } else if ua.contains("Macintosh") || ua.contains("Mac OS X") {
        Some("macos")
    } else if ua.contains("Linux") {
        Some("linux")
    } else {
        None
    };
    let chrome = token_major(ua, &["Chrome/", "Chromium/", "CriOS/"]);
    let edge = token_major(ua, &["Edg/", "EdgA/", "EdgiOS/"]);
    let opera = token_major(ua, &["OPR/"]);
    let firefox = token_major(ua, &["Firefox/", "FxiOS/"]);
    let (family, major): (Option<&'static str>, Option<u32>) =
        if chrome.is_some() || edge.is_some() || opera.is_some() {
            (Some("chromium"), chrome.or(edge).or(opera))
        } else if firefox.is_some() {
            (Some("gecko"), firefox)
        } else if has_token_with_digit(ua, "Safari/") && has_token_with_digit(ua, "Version/") {
            (Some("webkit"), token_major(ua, &["Version/"]))
        } else {
            (None, None)
        };
    // iOS rule (Phase 5.4.2.2): every browser on iOS runs WebKit, whatever
    // its brand token says — CriOS, EdgiOS and FxiOS included. Only the
    // family changes; the parsed version number is preserved.
    let family = if platform == Some("ios") && family.is_some() {
        Some("webkit")
    } else {
        family
    };
    ParsedUa { family, major: if family.is_some() { major } else { None }, platform }
}

/// Normalize an OS label from any surface to the validator's set. Mirrors
/// the TypeScript order exactly (including its quirks) for parity.
pub fn normalize_os(v: Option<&str>) -> Option<&'static str> {
    let s = v?.to_lowercase();
    if s.contains("win") {
        Some("windows")
    } else if s.contains("mac") || s.contains("darwin") || s.contains("osx") {
        Some("macos")
    } else if s.contains("android") {
        Some("android")
    } else if s.contains("armv") {
        // Android handsets report "Linux armv8l" (Phase 5.4.4): the
        // armv marker means Android, recognized before generic Linux —
        // mirrors the TypeScript change exactly.
        Some("android")
    } else if s.contains("ios") || s.contains("iphone") || s.contains("ipad") {
        Some("ios")
    } else if s.contains("linux") {
        Some("linux")
    } else {
        None
    }
}

fn cfg_str<'a>(cfg: Option<&'a Value>, path: &[&str]) -> Option<&'a str> {
    let mut cur = cfg?;
    for key in path {
        cur = cur.get(*key)?;
    }
    cur.as_str()
}

pub fn validate(input: &ValidationInput) -> Vec<Finding> {
    let mut findings: Vec<Finding> = Vec::new();
    fn push(findings: &mut Vec<Finding>, code: &'static str, severity: Severity, message: String) {
        findings.push(Finding { code, severity, message });
    }
    macro_rules! err {
        ($code:expr, $msg:expr $(,)?) => {
            push(&mut findings, $code, Severity::Error, $msg)
        };
    }
    macro_rules! warn {
        ($code:expr, $msg:expr $(,)?) => {
            push(&mut findings, $code, Severity::Warning, $msg)
        };
    }

    let ua = input.user_agent.as_str();
    let parsed = parse_user_agent(ua);
    let cfg = input.ua_config.as_ref();
    let override_ = cfg.map_or(false, |c| c.get("custom_override") == Some(&Value::Bool(true)));
    let profile_os = normalize_os(
        input
            .profile_os
            .as_deref()
            .or_else(|| cfg_str(cfg, &["selected", "platform"])),
    );
    let hints = input.client_hints.as_ref();
    let hints_os = normalize_os(hints.and_then(|h| h.get("platform")).and_then(|p| p.as_str()));

    if ua.is_empty() || parsed.family.is_none() {
        err!("H1", "The user agent cannot be parsed: no recognizable browser token.".to_string());
        return findings;
    }
    if let Some(engine) = input.engine_major {
        if !override_ && parsed.family == Some("chromium") && parsed.platform != Some("ios") && parsed.major != Some(engine) {
            err!(
                "H2",
                format!(
                    "The user agent's engine major ({}) does not match the installed engine ({}).",
                    parsed.major.map_or("unknown".to_string(), |m| m.to_string()),
                    engine
                ),
            );
        }
    }
    if let (Some(po), Some(pp)) = (profile_os, parsed.platform) {
        if po != pp {
            err!("H3", format!("The user agent claims {} but the profile's OS is {}.", pp, po));
        }
    }
    if let (Some(po), Some(ho)) = (profile_os, hints_os) {
        if ho != po {
            err!("H4", format!("The client hints claim {} but the profile's OS is {}.", ho, po));
        }
    }
    let selected_browser = cfg_str(cfg, &["selected", "browser_id"]);
    let family_blocked = parsed.family == Some("gecko")
        || parsed.family == Some("webkit")
        || selected_browser == Some("firefox")
        || selected_browser == Some("safari");
    if family_blocked {
        let msg = "This browser family cannot back a Chromium live runtime; it is available for laboratory/export use only.".to_string();
        if override_ {
            warn!("F1", msg);
        } else {
            err!("F1", msg);
        }
    }
    if let Some(h) = hints {
        let brand_major = major_of(h.get("brand_version").and_then(|b| b.as_str()));
        if let (Some(bm), Some(pm)) = (brand_major, parsed.major) {
            if bm != pm {
                warn!("W1", "The client hints' brand version does not match the user agent.".to_string());
            }
        } else if let (Some(ho), Some(pp)) = (hints_os, parsed.platform) {
            if ho != pp {
                warn!("W1", "The client hints' platform does not match the user agent.".to_string());
            }
        }
    }
    if let (Some((w, h)), Some(po)) = (input.screen, profile_os) {
        let desktop_sized = w >= 1600 && h >= 1000;
        if (po == "android" || po == "ios") && desktop_sized && !ua.contains("Mobile") {
            warn!(
                "W2",
                "A phone/tablet platform with a large desktop display and a non-mobile user agent is implausible.".to_string(),
            );
        }
    }
    let selected_major = major_of(cfg_str(cfg, &["selected", "browser_version"]));
    if let (Some(sm), Some(pm)) = (selected_major, parsed.major) {
        if sm != pm {
            warn!(
                "W3",
                format!(
                    "The selected catalog version (major {}) differs from the effective user agent (major {}).",
                    sm, pm
                ),
            );
        }
    }
    if override_ {
        warn!(
            "W4",
            "A manual user-agent override is active; the catalog selection is preserved alongside it.".to_string(),
        );
    }
    findings
}
