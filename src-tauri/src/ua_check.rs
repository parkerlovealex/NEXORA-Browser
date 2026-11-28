//! Authoritative UA validation at the profile-write boundary (Phase 4.3c.3).
//!
//! Every profile ingress — the editor, the local API, imports, temporary
//! profiles — funnels through `space::profile::save` or `save_profile_here`,
//! and both call [`enforce`] before anything is written. The rules live in
//! the `ua-validation` crate, the exact mirror of the frontend validator,
//! tested against the same shared fixtures.
//!
//! Policy:
//! - A payload WITH a `ua_config` key follows the full policy: every error
//!   finding blocks the save; warnings are logged, never silently "fixed".
//! - A payload WITHOUT `ua_config` is a legacy profile: it stays saveable
//!   (its data is preserved; the explicit legacy marking lands in 4.3c.6) —
//!   only H1 (an unparseable UA, i.e. corrupt data rather than a choice)
//!   blocks it.
//! - Nothing here rewrites the payload. The error carries the structured
//!   findings as JSON so the UI can explain what needs correction.

use serde_json::{json, Value};
use ua_validation::{validate, Finding, Severity, ValidationInput};

use crate::space::profile::StoredProfile;

/// The installed engine's major, from trusted local runtime information
/// only: the runtime's own record of what is installed on disk. The
/// compiled-in engine version is the documented fallback when nothing has
/// been installed yet. Never the upstream manifest, never the profile.
pub fn engine_major() -> Option<u32> {
    let version = crate::runtime::engine_version()
        .or_else(|| Some(crate::runtime::CHROMIUM_VERSION.to_string()))?;
    version.split('.').next()?.parse().ok()
}

fn input_of(stored: &StoredProfile) -> ValidationInput {
    let cfg = &stored.config;
    let get = |path: &[&str]| -> Option<&Value> {
        let mut cur: Option<&Value> = cfg.get(path[0]);
        for key in &path[1..] {
            cur = cur.and_then(|v| v.get(*key));
        }
        cur
    };
    let ua_config = cfg.get("ua_config").cloned();
    let profile_os = ua_config
        .as_ref()
        .and_then(|c| c.get("selected"))
        .and_then(|s| s.get("platform"))
        .and_then(|p| p.as_str())
        .map(str::to_string)
        .or_else(|| get(&["navigator", "platform"]).and_then(|p| p.as_str()).map(str::to_string));
    let screen = match (
        get(&["screen", "width"]).and_then(|v| v.as_u64()),
        get(&["screen", "height"]).and_then(|v| v.as_u64()),
    ) {
        (Some(w), Some(h)) if w > 0 && h > 0 => Some((w as u32, h as u32)),
        _ => None,
    };
    ValidationInput {
        user_agent: get(&["navigator", "user_agent"]).and_then(|u| u.as_str()).unwrap_or("").to_string(),
        client_hints: cfg.get("client_hints").filter(|h| h.is_object()).cloned(),
        ua_config,
        profile_os,
        engine_major: engine_major(),
        screen,
    }
}

/// Validate a profile about to be written. Ok(findings) when the save may
/// proceed (findings may still carry warnings); Err with the structured
/// findings JSON when a hard rule blocks it.
pub fn enforce(stored: &StoredProfile) -> anyhow::Result<Vec<Finding>> {
    let findings = validate(&input_of(stored));
    let legacy = !stored.config.contains_key("ua_config");
    let blocking: Vec<&Finding> = findings
        .iter()
        .filter(|f| f.severity == Severity::Error && (!legacy || f.code == "H1"))
        .collect();
    for f in &findings {
        if f.severity == Severity::Warning {
            eprintln!("[ua-validation] {}: {}", f.code, f.message);
        }
    }
    if blocking.is_empty() {
        return Ok(findings);
    }
    let report = json!({
        "error": "ua_validation_failed",
        "legacy": legacy,
        "findings": findings.iter().map(|f| json!({
            "code": f.code,
            "severity": f.severity,
            "message": f.message,
        })).collect::<Vec<_>>(),
    });
    anyhow::bail!("UA validation failed: {}", report);
}
