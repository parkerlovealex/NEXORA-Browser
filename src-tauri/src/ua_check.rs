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

/// The write boundary's catalog check, dispatched by the release
/// the profile's selection names (v2.3.0 Stage 2C):
/// - no selection, or a selection naming the bundled release: the
///   pinned bundled check, exactly as before;
/// - a selection naming a downloaded release: re-derivation
///   against that release's stored snapshot, re-verified end to
///   end by the catalog store boundary (signature, artifact
///   hashes, cross-file agreement, dataset checksum). When the
///   snapshot is not a live pointer target or fails verification,
///   the write fails closed — a selection the boundary cannot
///   re-derive is never waved through.
fn check_profile_catalog(user_agent: &str, ua_config: &Value) -> Result<(), String> {
    let engine_version = crate::runtime::engine_version();
    let named_release = ua_config
        .get("selected")
        .and_then(|s| s.get("catalog_release_id"))
        .and_then(Value::as_str);
    match named_release {
        None | Some(ua_validation::catalog::CATALOG_RELEASE_ID) => {
            ua_validation::catalog::check_catalog(user_agent, ua_config, engine_version.as_deref())
        }
        Some(release_id) => {
            let data = crate::catalog_store_boundary::verified_snapshot_data(release_id)
                .ok_or_else(|| {
                    format!(
                        "the catalog snapshot for release {release_id} is not available to the write boundary; the selection cannot be verified"
                    )
                })?;
            ua_validation::catalog::check_catalog_from(
                &data,
                user_agent,
                ua_config,
                engine_version.as_deref(),
            )
        }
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
    // from the catalog the selection names. The engine descriptor here is
    // the runtime's actual installed engine — never the compiled-in
    // fallback engine_major() uses for the legacy validator.
    if let Some(cfg) = stored.config.get("ua_config") {
        if let Err(message) = check_profile_catalog(&input.user_agent, cfg) {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // The fixtures' engine (src/entities/profile/lib/ua-validation-fixtures.json):
    // with nothing installed, `engine_major` falls back to the compiled-in
    // CHROMIUM_VERSION, whose major is 158.
    const UA_WIN_158: &str =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    const UA_WIN_140: &str =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
    const UA_MAC_158: &str =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

    fn stored(payload: Value) -> StoredProfile {
        serde_json::from_value(payload).expect("a test payload is a stored profile")
    }

    /// A stored profile the way an ingress hands it over: `_meta` plus the
    /// fingerprint config flattened beside it.
    fn profile(ua: &str, ua_config: Option<Value>) -> StoredProfile {
        let mut payload = json!({
            "_meta": { "id": "" },
            "navigator": { "user_agent": ua, "platform": "Win32" },
        });
        if let Some(cfg) = ua_config {
            payload["ua_config"] = cfg;
        }
        stored(payload)
    }

    fn normal() -> Value {
        json!({ "schema_version": 1, "mode": "browser", "custom_override": false, "selected": null })
    }

    fn refused(p: &StoredProfile) -> String {
        enforce(p).expect_err("the boundary must refuse").to_string()
    }

    /// Phase 4.3c.7 Item 1 (Rust supplement), proof 1: the real `enforce`
    /// rejects an unparseable user agent. H1 blocks even a legacy profile —
    /// corrupt data is not a choice the legacy policy preserves.
    #[test]
    fn enforce_rejects_an_unparseable_user_agent() {
        let _root = crate::store::test_root("ua-check-h1");
        let err = refused(&profile("not a user agent", None));
        assert!(err.contains("UA validation failed"), "{err}");
        assert!(err.contains("\"code\":\"H1\""), "{err}");
    }

    /// Proof 1: a normal profile whose UA names another engine major than
    /// the installed engine is rejected (H2).
    #[test]
    fn enforce_rejects_an_engine_mismatch_for_a_normal_profile() {
        let _root = crate::store::test_root("ua-check-h2");
        let err = refused(&profile(UA_WIN_140, Some(normal())));
        assert!(err.contains("\"code\":\"H2\""), "{err}");
    }

    /// Proof 1: a UA claiming another OS than the profile's is rejected (H3).
    #[test]
    fn enforce_rejects_a_user_agent_contradicting_the_profiles_os() {
        let _root = crate::store::test_root("ua-check-h3");
        let err = refused(&profile(UA_MAC_158, Some(normal())));
        assert!(err.contains("\"code\":\"H3\""), "{err}");
    }

    /// Proof 2: a malformed `ua_config` fails closed — the INVALID report,
    /// whatever shape the malformation takes.
    #[test]
    fn enforce_fails_closed_on_a_malformed_ua_config() {
        let _root = crate::store::test_root("ua-check-invalid");
        for cfg in [
            json!({ "schema_version": 2, "mode": "browser" }),
            json!({ "schema_version": 1, "mode": "bogus" }),
            json!("garbage"),
        ] {
            let err = refused(&profile(UA_WIN_158, Some(cfg)));
            assert!(err.contains("\"code\":\"INVALID\""), "{err}");
            assert!(err.contains("\"class\":\"invalid\""), "{err}");
        }
    }

    /// Proof 5 at the boundary: valid profiles pass — a legacy one with no
    /// `ua_config` at all, and a normal selection-free one.
    #[test]
    fn enforce_accepts_valid_profiles() {
        let _root = crate::store::test_root("ua-check-valid");
        for p in [profile(UA_WIN_158, None), profile(UA_WIN_158, Some(normal()))] {
            let findings = enforce(&p).expect("a valid profile passes the boundary");
            assert!(
                findings.iter().all(|f| f.severity != Severity::Error),
                "no error findings for a valid profile: {findings:?}"
            );
        }
    }

    /// Stage 2C (Point B): a selection naming a downloaded release
    /// whose snapshot the boundary cannot verify — here no snapshot
    /// is stored at all — is refused at the write boundary. The
    /// write fails closed; the selection is never re-derived
    /// against the bundled catalog or anything else.
    #[test]
    fn enforce_rejects_a_selection_whose_named_snapshot_is_unavailable() {
        let _root = crate::store::test_root("ua-check-unavailable");
        let cfg = json!({
            "schema_version": 1, "mode": "browser", "custom_override": false,
            "selected": {
                "catalog_release_id": "2026.12.05.2", "platform": "windows",
                "device_id": null, "browser_id": "chrome",
                "browser_version": "158.0.0.0", "template_id": null,
            },
        });
        let err = refused(&profile(UA_WIN_158, Some(cfg)));
        assert!(err.contains("\"code\":\"CATALOG\""), "{err}");
        assert!(err.contains("not available to the write boundary"), "{err}");
    }

    /// The manual-override exemption lives in the real validator: an engine
    /// mismatch under an override is a warning (W4), not a refusal.
    #[test]
    fn enforce_keeps_the_manual_override_engine_exemption() {
        let _root = crate::store::test_root("ua-check-override");
        let manual = json!({ "schema_version": 1, "mode": "browser", "custom_override": true, "selected": null });
        let findings = enforce(&profile(UA_WIN_140, Some(manual))).expect("an override passes");
        assert!(findings.iter().any(|f| f.code == "W4"), "{findings:?}");
        assert!(findings.iter().all(|f| f.severity != Severity::Error), "{findings:?}");
    }
}
