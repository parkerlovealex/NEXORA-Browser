//! Authoritative UA validation at the profile-write boundary (Phase 4.3c.3).
//!
//! Every profile ingress — the editor, the local API, imports, temporary
//! profiles — funnels through `space::profile::save` or `save_profile_here`,
//! and both call [`enforce`] before anything is written. The rules live in
//! the `ua-validation` crate, the exact mirror of the frontend validator,
//! tested against the same shared fixtures.
//!
//! Policy (Phase 4.3c.6, Commit 5.1 — the shared classifier decides):
//! - Legacy (no `ua_config`, an explicit null, or the legacy marker):
//!   only H1 (an unparseable UA, i.e. corrupt data rather than a choice)
//!   blocks the save; the profile's data is preserved.
//! - Normal and ManualOverride: every error finding blocks. The H2
//!   engine-major exemption for a manual override lives inside the
//!   validator itself, which reads the same `ua_config`.
//! - Invalid (a malformed `ua_config` block): fail closed — the write is
//!   rejected with a diagnostic, no privileges are inferred from the
//!   malformed data, and the stored payload is left untouched.
//! - Nothing here rewrites the payload. The error carries the structured
//!   findings as JSON so the UI can explain what needs correction.
//! - Catalog selections (Phase 5.4.2.4): the UA re-derived from the
//!   pinned bundled catalog must match the stored effective UA (or the
//!   catalog override baseline), judged against the runtime's actual
//!   installed engine. A mismatch blocks the write like any hard rule.

use serde_json::{json, Value};
use ua_validation::classifier::{classify, UaClass};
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
    let class = classify(stored.config.get("ua_config"));
    if class == UaClass::Invalid {
        // Fail closed. The malformed block is evidence, not a policy: it
        // grants no override exemption, and rejecting the write leaves the
        // stored payload exactly as it was.
        let report = json!({
            "error": "ua_validation_failed",
            "class": class,
            "legacy": false,
            "findings": [{
                "code": "INVALID",
                "severity": "error",
                "message": "The stored ua_config is malformed; the write is rejected and the original data is preserved.",
            }],
        });
        anyhow::bail!("UA validation failed: {}", report);
    }
    let input = input_of(stored);
    let findings = validate(&input);
    let legacy = class == UaClass::Legacy;
    // Phase 5.4.2.4: catalog re-derivation at the write boundary. When the
    // profile carries a catalog selection, the effective UA (or, for a
    // manual override, the catalog baseline) must equal the UA re-derived
    // from the pinned bundled catalog. The engine descriptor here is the
    // runtime's actual installed engine — never the compiled-in fallback
    // engine_major() uses for the legacy validator.
    if let Some(cfg) = stored.config.get("ua_config") {
        if let Err(message) =
            ua_validation::catalog::check_catalog(&input.user_agent, cfg, crate::runtime::engine_version().as_deref())
        {
            let mut all: Vec<Value> = findings
                .iter()
                .map(|f| json!({
                    "code": f.code,
                    "severity": f.severity,
                    "message": f.message,
                }))
                .collect();
            all.push(json!({
                "code": "CATALOG",
                "severity": "error",
                "message": message,
            }));
            let report = json!({
                "error": "ua_validation_failed",
                "class": class,
                "legacy": legacy,
                "findings": all,
            });
            anyhow::bail!("UA validation failed: {}", report);
        }
    }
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
        "class": class,
        "legacy": legacy,
        "findings": findings.iter().map(|f| json!({
            "code": f.code,
            "severity": f.severity,
            "message": f.message,
        })).collect::<Vec<_>>(),
    });
    anyhow::bail!("UA validation failed: {}", report);
}
