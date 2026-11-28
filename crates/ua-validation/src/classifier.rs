//! Profile classification (Phase 4.3c.6) — the authoritative Rust mirror
//! of `classifyUa` in `src/entities/profile/model/uaConfig.ts`. The two
//! implementations must agree exactly; both are tested against the shared
//! fixtures in `src/entities/profile/lib/ua-classifier-fixtures.json`
//! (see `tests/classifier_fixtures.rs` in this crate).
//!
//! The classifier reads the RAW stored `ua_config` block and answers
//! which migration/validation policy applies. Shape rules — any failure
//! makes the block Invalid (a state of its own: the data is preserved
//! verbatim, no policy privileges are inferred from it, and the
//! authoritative write boundary fails closed):
//! S1 the block is a plain object; S2 schema_version is exactly 1;
//! S3 mode is "browser" or "application"; S4 custom_override, when
//! present, is a boolean; S5 selected, when present, is null or a plain
//! object whose known fields are strings or null; S6 origin, when
//! present, is "legacy" | "engine-default" | "donor"; S7 override_base,
//! when present, is { user_agent: non-empty string, source: "donor" |
//! "catalog" | "engine-default" | "stored" }.
//!
//! Precedence for a well-formed block (GPT's exact order):
//! P1 custom_override is true → ManualOverride;
//! P2 selected is not null → Normal;
//! P3 origin is "legacy" → Legacy;
//! P4 otherwise → Normal.
//! An absent block (no key, or an explicit null) is Legacy.
//! Classification is not validity: a manual override without an
//! override_base still classifies as ManualOverride.

use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum UaClass {
    Legacy,
    Normal,
    ManualOverride,
    Invalid,
}

const SELECTION_FIELDS: [&str; 6] = [
    "catalog_release_id",
    "platform",
    "device_id",
    "browser_id",
    "browser_version",
    "template_id",
];

const ORIGINS: [&str; 3] = ["legacy", "engine-default", "donor"];
const BASE_SOURCES: [&str; 4] = ["donor", "catalog", "engine-default", "stored"];

/// `None` = the stored profile has no `ua_config` key at all.
pub fn classify(config: Option<&Value>) -> UaClass {
    let raw = match config {
        None => return UaClass::Legacy,
        Some(v) => v,
    };
    if raw.is_null() {
        return UaClass::Legacy;
    }
    let Some(obj) = raw.as_object() else {
        return UaClass::Invalid;
    };
    // S2, S3
    if obj.get("schema_version").and_then(Value::as_u64) != Some(1) {
        return UaClass::Invalid;
    }
    if !matches!(obj.get("mode").and_then(Value::as_str), Some("browser") | Some("application")) {
        return UaClass::Invalid;
    }
    // S4
    if let Some(v) = obj.get("custom_override") {
        if !v.is_boolean() {
            return UaClass::Invalid;
        }
    }
    // S5
    if let Some(sel) = obj.get("selected") {
        if !sel.is_null() {
            let Some(sel) = sel.as_object() else {
                return UaClass::Invalid;
            };
            for k in SELECTION_FIELDS {
                if let Some(v) = sel.get(k) {
                    if !v.is_null() && !v.is_string() {
                        return UaClass::Invalid;
                    }
                }
            }
        }
    }
    // S6
    if let Some(o) = obj.get("origin") {
        if !ORIGINS.contains(&o.as_str().unwrap_or("")) {
            return UaClass::Invalid;
        }
    }
    // S7
    if let Some(b) = obj.get("override_base") {
        if !b.is_null() {
            let Some(b) = b.as_object() else {
                return UaClass::Invalid;
            };
            match b.get("user_agent").and_then(Value::as_str) {
                Some(ua) if !ua.is_empty() => {}
                _ => return UaClass::Invalid,
            }
            if !BASE_SOURCES.contains(&b.get("source").and_then(Value::as_str).unwrap_or("")) {
                return UaClass::Invalid;
            }
        }
    }
    // Precedence P1–P4.
    if obj.get("custom_override").and_then(Value::as_bool) == Some(true) {
        return UaClass::ManualOverride;
    }
    if let Some(sel) = obj.get("selected") {
        if !sel.is_null() {
            return UaClass::Normal;
        }
    }
    if obj.get("origin").and_then(Value::as_str) == Some("legacy") {
        return UaClass::Legacy;
    }
    UaClass::Normal
}
