//! Catalog snapshot verification and UA re-derivation (Phase 5.4.2.4) —
//! the Rust counterpart of the TypeScript catalog loader (Phase 5.4.1) and
//! generator (Phase 5.4.2.1), used at the profile-write boundary.
//!
//! The four catalog files are embedded at compile time from
//! `public/catalog/` — the same bytes the frontend bundles — and verified
//! against the pins below (release, size, SHA-256) before any use. The
//! pins mirror `PINNED_CATALOG_FILES` in
//! `src/entities/catalog/model/catalogSnapshot.ts`; a TypeScript parity
//! test asserts the two pin sets agree, and the tests here assert the
//! embedded bytes hash to them. The published manifest is UNSIGNED:
//! verification here is integrity checking against the accepted release,
//! never publisher authentication.
//!
//! Generation mirrors `uaGenerator.ts` rule-for-rule and is tested against
//! the shared golden fixtures (`ua-generator-fixtures.json`). The engine
//! descriptor is supplied by the caller from
//! `runtime::engine_version()` — the actual installed engine. This module
//! never substitutes a compiled-in version for a catalog decision: an
//! unknown descriptor fails every check that needs one, and wherever the
//! descriptor is consumed it is first validated strictly — the whole
//! string must be a dotted numeric version, the TypeScript catalog rule.
//!
//! Stage 2C (v2.3.0): the derivation is parameterized over catalog
//! DATA. The bundled functions below keep the pinned embedded
//! snapshot; `check_catalog_from` and its generation counterparts
//! derive from a caller-supplied snapshot instead — the app
//! supplies the ACTIVE verified snapshot it resolved and verified
//! from its catalog store (signature, artifact hashes, cross-file
//! agreement, dataset checksum), so a selection recorded against a
//! downloaded release re-derives against that release's own data.
//! On a unified snapshot the desktop derivation is the unified
//! engine's (see `unified.rs`), including the Stage 2C
//! materialization pairing resolution; Android and application
//! templates derive from the same snapshot's device and template
//! records. A selection naming any other release than the data's
//! is stale and fails, exactly as the TypeScript generator's
//! release check fails against the active facade.
//!
//! Stage 2D.4 corrective amendment: the Android derivation follows
//! the unified contract on unified data, exactly as the TypeScript
//! generator does — the (android, browser) pair resolves through
//! the unified engine first (the Android candidates are refused),
//! and the Chrome token renders in tpl.android.chrome's declared
//! format. Legacy-only data derives exactly as before.
//!
//! Write-boundary policy (the manual-override safeguard):
//! - a profile with no catalog selection is untouched by this module;
//! - a normal selection: the stored effective UA must equal the
//!   re-derived UA byte-for-byte;
//! - a manual override whose override_base source is "catalog": the
//!   BASELINE UA must equal the re-derived UA (the override text itself
//!   is the user's own and is not compared);
//! - a manual override with any other baseline source (donor, stored,
//!   engine-default) or no baseline: no catalog comparison — provenance
//!   semantics are preserved.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

use crate::classifier::{classify, UaClass};

pub const CATALOG_RELEASE_ID: &str = "2026.11.28.3";

const PINNED_FILES: [(&str, &str, usize); 4] = [
    ("manifest", "5a0a3af04fb95731756f1e075dacc8e51663f96022f86edb40c85792a2e11489", 1120),
    ("desktop", "ddda4e8828c994172020886c00336310097edeb44c17ecefb1b9e490b1ab4a1e", 37975),
    ("devices", "5dc5b4fc0d4c24e54e5be26e7ff6efc6b2559f8fce274cc5d57bb72281e46a5c", 140758),
    ("uaTemplates", "33a3d05d4c50adb1bcc43e2493f2884cfb49ce7e6184792257177abb41c360d8", 24956),
];

const MANIFEST_JSON: &str = include_str!("../../../public/catalog/catalog-manifest.json");
const DESKTOP_JSON: &str = include_str!("../../../public/catalog/desktop-catalog.json");
const DEVICES_JSON: &str = include_str!("../../../public/catalog/devices.json");
const TEMPLATES_JSON: &str = include_str!("../../../public/catalog/ua_templates.json");

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{:02x}", b));
    }
    out
}

struct Snapshot {
    desktop: Value,
    devices: Value,
    ua_templates: Value,
}

fn load_snapshot() -> Result<Snapshot, String> {
    let raw: [(&str, &str); 4] = [
        ("manifest", MANIFEST_JSON),
        ("desktop", DESKTOP_JSON),
        ("devices", DEVICES_JSON),
        ("uaTemplates", TEMPLATES_JSON),
    ];
    let mut parsed: Vec<Value> = Vec::with_capacity(4);
    for (key, text) in raw {
        let (_, pin_hash, pin_size) = PINNED_FILES.iter().find(|(k, _, _)| *k == key).unwrap();
        if text.len() != *pin_size {
            return Err(format!(
                "bundled catalog file {key} has {} bytes, the pin expects {pin_size}",
                text.len()
            ));
        }
        let hash = sha256_hex(text.as_bytes());
        if hash != *pin_hash {
            return Err(format!("bundled catalog file {key} fails its SHA-256 pin"));
        }
        parsed.push(
            serde_json::from_str(text)
                .map_err(|e| format!("bundled catalog file {key} does not parse: {e}"))?,
        );
    }
    let manifest = &parsed[0];
    if manifest.get("catalogReleaseId").and_then(Value::as_str) != Some(CATALOG_RELEASE_ID) {
        return Err("bundled catalog manifest names a different release than the pin".to_string());
    }
    // The manifest's own artifact records must agree with the embedded bytes.
    for (key, artifact_key) in [("desktop", "desktop"), ("devices", "devices"), ("uaTemplates", "uaTemplates")] {
        let artifact = manifest
            .get("artifacts")
            .and_then(|a| a.get(artifact_key))
            .ok_or_else(|| format!("bundled catalog manifest has no {artifact_key} artifact record"))?;
        let text = raw.iter().find(|(k, _)| *k == key).unwrap().1;
        if artifact.get("sha256").and_then(Value::as_str) != Some(sha256_hex(text.as_bytes()).as_str())
            || artifact.get("sizeBytes").and_then(Value::as_u64) != Some(text.len() as u64)
        {
            return Err(format!(
                "bundled catalog manifest's {artifact_key} record disagrees with the embedded file"
            ));
        }
    }
    // Cross-file release agreement.
    let desktop = &parsed[1];
    let devices = &parsed[2];
    let ua_templates = &parsed[3];
    if desktop.get("catalogReleaseId").and_then(Value::as_str) != Some(CATALOG_RELEASE_ID)
        || devices
            .get("meta")
            .and_then(|m| m.get("catalogReleaseId"))
            .and_then(Value::as_str)
            != Some(CATALOG_RELEASE_ID)
        || ua_templates.get("catalogReleaseId").and_then(Value::as_str) != Some(CATALOG_RELEASE_ID)
    {
        return Err("bundled catalog files disagree on the catalog release".to_string());
    }
    Ok(Snapshot {
        desktop: desktop.clone(),
        devices: devices.clone(),
        ua_templates: ua_templates.clone(),
    })
}

/// One catalog snapshot's derivation data (Stage 2C): the release
/// identity plus the parsed artifact payloads the generator reads.
/// The bundled snapshot converts into this shape with `unified`
/// None (the bundled release predates the unified dataset); a
/// downloaded snapshot supplies its unified dataset root
/// ({dataset, sections}) when its manifest lists one.
#[derive(Debug, Clone)]
pub struct CatalogData {
    pub release_id: String,
    pub desktop: Value,
    pub devices: Value,
    pub ua_templates: Value,
    pub unified: Option<Value>,
}

/// The pinned bundled snapshot as derivation data.
pub fn bundled_data() -> Result<CatalogData, String> {
    let snap = snapshot()?;
    Ok(CatalogData {
        release_id: CATALOG_RELEASE_ID.to_string(),
        desktop: snap.desktop.clone(),
        devices: snap.devices.clone(),
        ua_templates: snap.ua_templates.clone(),
        unified: None,
    })
}

fn snapshot() -> Result<&'static Snapshot, String> {
    static SNAPSHOT: OnceLock<Result<Snapshot, String>> = OnceLock::new();
    match SNAPSHOT.get_or_init(load_snapshot) {
        Ok(s) => Ok(s),
        Err(e) => Err(e.clone()),
    }
}

/// Verify the embedded snapshot against the pins (release, sizes,
/// SHA-256, manifest agreement, cross-file release). Exposed for tests
/// and for callers that want the check without a selection.
pub fn verify_bundled_snapshot() -> Result<(), String> {
    snapshot().map(|_| ())
}

/// A catalog selection: the six `UaSelection` fields, parsed from a stored
/// `ua_config.selected` object.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CatalogSelection {
    pub catalog_release_id: Option<String>,
    pub platform: Option<String>,
    pub device_id: Option<String>,
    pub browser_id: Option<String>,
    pub browser_version: Option<String>,
    pub template_id: Option<String>,
}

impl CatalogSelection {
    pub fn from_value(selected: &Value) -> Result<CatalogSelection, String> {
        let obj = selected
            .as_object()
            .ok_or_else(|| "the catalog selection is malformed".to_string())?;
        let field = |name: &str| -> Result<Option<String>, String> {
            match obj.get(name) {
                None | Some(Value::Null) => Ok(None),
                Some(Value::String(s)) => Ok(Some(s.clone())),
                Some(_) => Err(format!("the catalog selection field {name} is malformed")),
            }
        };
        Ok(CatalogSelection {
            catalog_release_id: field("catalog_release_id")?,
            platform: field("platform")?,
            device_id: field("device_id")?,
            browser_id: field("browser_id")?,
            browser_version: field("browser_version")?,
            template_id: field("template_id")?,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Application {
    Eligible,
    NotApplicable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedUa {
    pub ua: String,
    pub application: Application,
}

fn major_of(version: Option<&str>) -> Option<u32> {
    let s = version?;
    let digits: String = s.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

/// Strict engine-descriptor validation, equivalent to the TypeScript
/// catalog rule (/^\d+(\.\d+)*$/): the WHOLE descriptor must be a dotted
/// numeric version before its major may be read. Leading-digit extraction
/// (major_of) is for UA tokens, never for the descriptor — a malformed
/// descriptor is an unknown engine, not a guessed one.
fn descriptor_major(engine_version: Option<&str>) -> Result<u32, String> {
    let s = engine_version.unwrap_or("").trim();
    if s.is_empty() {
        return Err(
            "engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied"
                .to_string(),
        );
    }
    let mut major: Option<u32> = None;
    for (i, part) in s.split('.').enumerate() {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!(
                "engine unknown: the installed engine descriptor is malformed (\"{s}\")"
            ));
        }
        if i == 0 {
            major = part.parse().ok();
        }
    }
    major.ok_or_else(|| {
        "engine unknown: the installed engine descriptor is malformed".to_string()
    })
}

/// The website's numeric version ordering (segments split on [._-],
/// numeric compare, string compare on ties); returns the latest.
fn latest_version(versions: &[String]) -> Option<String> {
    let mut unique: Vec<&String> = Vec::new();
    for v in versions {
        if !unique.contains(&v) {
            unique.push(v);
        }
    }
    let seg = |v: &str| -> Vec<i64> {
        v.split(|c| c == '.' || c == '_' || c == '-')
            .map(|x| x.parse::<i64>().unwrap_or(0))
            .collect()
    };
    unique.sort_by(|a, b| {
        let (aa, bb) = (seg(a), seg(b));
        for i in 0..aa.len().max(bb.len()) {
            let diff = aa.get(i).copied().unwrap_or(0) - bb.get(i).copied().unwrap_or(0);
            if diff != 0 {
                return diff.cmp(&0);
            }
        }
        a.cmp(b)
    });
    unique.last().map(|s| s.to_string())
}

fn resolve_build(device: &Value, os_version: &str) -> Option<String> {
    if let Some(direct) = device
        .get("builds")
        .and_then(|b| b.get(os_version))
        .and_then(Value::as_str)
    {
        if !direct.is_empty() {
            return Some(direct.to_string());
        }
    }
    device
        .get("buildsRecent")
        .and_then(Value::as_array)?
        .iter()
        .find(|x| match x.get("version") {
            Some(Value::String(s)) => s == os_version,
            Some(Value::Number(n)) => n.to_string() == os_version,
            _ => false,
        })
        .and_then(|x| x.get("build").and_then(Value::as_str))
        .filter(|b| !b.is_empty())
        .map(str::to_string)
}

enum Verdict {
    Eligible,
    NotApplicable,
}

/// Judge a generated UA against a catalog compatibility object and the
/// installed-engine descriptor — the same rules as the TypeScript
/// generator's judgeCompatibility.
fn judge_compatibility(compat: Option<&Value>, engine_version: Option<&str>) -> Result<Verdict, String> {
    let compat = compat
        .filter(|c| c.is_object())
        .ok_or_else(|| "the catalog records no engine compatibility for this selection".to_string())?;
    if compat.get("status").and_then(Value::as_str) == Some("unknown") {
        return Ok(Verdict::NotApplicable);
    }
    match compat.get("family").and_then(Value::as_str) {
        Some("gecko") | Some("webkit") => Ok(Verdict::NotApplicable),
        Some("chromium") => {
            let majors: Vec<i64> = compat
                .get("majors")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_i64).collect())
                .unwrap_or_default();
            if majors.is_empty() {
                return Err(
                    "engine compatibility cannot be established: the catalog records no engine majors for this selection"
                        .to_string(),
                );
            }
            let installed = descriptor_major(engine_version)?;
            if !(majors.len() == 1 && majors[0] == installed as i64) {
                let listed: Vec<String> = majors.iter().map(|m| m.to_string()).collect();
                return Err(format!(
                    "engine major mismatch: the catalog engine major for this selection is {}, the installed engine is {}",
                    listed.join("/"),
                    installed
                ));
            }
            Ok(Verdict::Eligible)
        }
        _ => Err("the catalog records an unrecognised engine family for this selection".to_string()),
    }
}

fn check_release(expected_release: &str, selection: &CatalogSelection) -> Result<(), String> {
    if selection.catalog_release_id.as_deref() != Some(expected_release) {
        return Err(format!(
            "stale selection: it names catalog release {}, the bundled catalog is {}",
            selection.catalog_release_id.as_deref().unwrap_or("(none)"),
            expected_release
        ));
    }
    Ok(())
}

fn verdict_application(v: Verdict) -> Application {
    match v {
        Verdict::Eligible => Application::Eligible,
        Verdict::NotApplicable => Application::NotApplicable,
    }
}

/// Desktop generation from a unified dataset (Stage 2C) — the
/// mirror of generateDesktopUaUnified in the TypeScript generator:
/// the (platform, browser) pair resolves to its one verified
/// unified template, the selection's versions resolve through the
/// template's recorded pairing, the unified engine assembles the
/// UA, and applicability is judged from the record's own engine
/// family under the H2 Chromium-major rule.
fn generate_desktop_ua_unified(
    unified: &Value,
    platform: &str,
    browser_id: &str,
    browser_version: &str,
    engine_version: Option<&str>,
) -> Result<GeneratedUa, String> {
    let template = crate::unified::resolve_unified_template(unified, platform, browser_id)?;
    let inputs = crate::unified::resolve_materialization_inputs(unified, template, browser_version)?;
    let template_id = template.get("id").and_then(Value::as_str).unwrap_or("");
    let ua = crate::unified::generate_unified_ua(unified, template_id, &inputs)?;
    let family = template.get("engine_family").and_then(Value::as_str).unwrap_or("undefined");
    match family {
        "gecko" | "webkit" => Ok(GeneratedUa { ua, application: Application::NotApplicable }),
        "blink" => {
            if let Some(token_major) = chromium_token_major(&ua) {
                let installed = major_of(engine_version).ok_or_else(|| {
                    "engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied"
                        .to_string()
                })?;
                if token_major != installed {
                    return Err(format!(
                        "engine major mismatch: the template's Chromium major is {token_major}, the installed engine is {installed}"
                    ));
                }
            }
            Ok(GeneratedUa { ua, application: Application::Eligible })
        }
        _ => Err(format!(
            "the unified catalog records an unrecognised engine family \"{family}\" for template \"{template_id}\""
        )),
    }
}

/// Re-derive the UA for a browser selection — the Rust mirror of the
/// TypeScript generator's generateBrowserUa (desktop + Android; iOS
/// remains rejected until its generation is separately authorized).
pub fn generate_browser_ua(
    selection: &CatalogSelection,
    engine_version: Option<&str>,
) -> Result<GeneratedUa, String> {
    generate_browser_ua_from(&bundled_data()?, selection, engine_version)
}

/// generate_browser_ua against caller-supplied snapshot data
/// (Stage 2C): the same derivation, with the release check and
/// every artifact read bound to `data` — and, when the data
/// carries a unified dataset, the desktop path served by the
/// unified engine from that dataset.
pub fn generate_browser_ua_from(
    data: &CatalogData,
    selection: &CatalogSelection,
    engine_version: Option<&str>,
) -> Result<GeneratedUa, String> {
    check_release(&data.release_id, selection)?;
    if selection.template_id.is_some() {
        return Err("this selection names an application template; use generate_app_ua".to_string());
    }
    let platform = selection.platform.as_deref().unwrap_or("");
    let browser_id = selection.browser_id.as_deref().unwrap_or("");
    let browser_version = selection.browser_version.as_deref().unwrap_or("");
    if browser_id.is_empty() || browser_version.is_empty() {
        return Err("the selection does not name a browser and version".to_string());
    }
    if platform == "ios" {
        return Err("iOS generation is deferred to Phase 5.4.2.2 (classifier correction)".to_string());
    }

    if platform == "windows" || platform == "macos" {
        if let Some(unified) = &data.unified {
            return generate_desktop_ua_unified(unified, platform, browser_id, browser_version, engine_version);
        }
        let browser = data
            .desktop
            .get("platforms")
            .and_then(|p| p.get(platform))
            .and_then(|p| p.get("browsers"))
            .and_then(|b| b.get(browser_id))
            .ok_or_else(|| format!("the catalog has no {browser_id} browser for {platform}"))?;
        let record = browser
            .get("versions")
            .and_then(Value::as_array)
            .and_then(|vs| vs.iter().find(|v| v.get("uaVersion").and_then(Value::as_str) == Some(browser_version)))
            .ok_or_else(|| format!("the catalog has no {browser_id} version {browser_version} for {platform}"))?;
        if browser_id == "safari" && platform != "macos" {
            return Err("Safari is only available for macOS".to_string());
        }
        let chromium_platform =
            if platform == "windows" { "Windows NT 10.0; Win64; x64" } else { "Macintosh; Intel Mac OS X 10_15_7" };
        let ua = if browser_id == "firefox" {
            let firefox_platform =
                if platform == "windows" { "Windows NT 10.0; Win64; x64" } else { "Macintosh; Intel Mac OS X 10.15" };
            format!("Mozilla/5.0 ({firefox_platform}; rv:{browser_version}) Gecko/20100101 Firefox/{browser_version}")
        } else if browser_id == "safari" {
            format!(
                "Mozilla/5.0 ({chromium_platform}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{browser_version} Safari/605.1.15"
            )
        } else {
            let engine = record
                .get("engineVersion")
                .and_then(Value::as_str)
                .filter(|e| !e.is_empty())
                .ok_or_else(|| format!("the catalog record for {browser_id} {browser_version} carries no engine version"))?;
            let base = format!(
                "Mozilla/5.0 ({chromium_platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{engine} Safari/537.36"
            );
            match browser_id {
                "chrome" => base,
                "edge" => format!("{base} Edg/{browser_version}"),
                "opera" => format!("{base} OPR/{browser_version}"),
                _ => return Err(format!("unsupported {platform} browser: {browser_id}")),
            }
        };
        let verdict = judge_compatibility(record.get("engineCompatibility"), engine_version)?;
        return Ok(GeneratedUa { ua, application: verdict_application(verdict) });
    }

    if platform == "android" {
        // Unified contract (Stage 2D.4 corrective amendment — the
        // mirror of the TypeScript generator): when the data carries
        // a unified dataset, the (android, browser) pair must first
        // resolve to a verified unified template. The Android
        // candidates (Edge, Opera, Yandex) resolve none and are
        // refused here, at the write boundary's own derivation — a
        // stored profile naming one can never re-derive. The Chrome
        // token below is rendered in the resolved template's
        // declared format; legacy-only data is untouched.
        let unified_template = match &data.unified {
            Some(unified) => Some(crate::unified::resolve_unified_template(unified, "android", browser_id)?),
            None => None,
        };
        let device = data
            .devices
            .get("android")
            .and_then(Value::as_array)
            .and_then(|ds| ds.iter().find(|d| d.get("id").and_then(Value::as_str) == selection.device_id.as_deref()))
            .ok_or_else(|| {
                format!(
                    "the catalog has no Android device \"{}\"",
                    selection.device_id.as_deref().unwrap_or("(none)")
                )
            })?;
        let os_versions: Vec<String> = device
            .get("osVersions")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|v| match v {
                        Value::String(s) => Some(s.clone()),
                        Value::Number(n) => Some(n.to_string()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        let os_version = latest_version(&os_versions)
            .ok_or_else(|| format!("device {} has no supported OS versions in the catalog", device.get("id").and_then(Value::as_str).unwrap_or("?")))?;
        let build = resolve_build(device, &os_version).ok_or_else(|| {
            format!(
                "the catalog records no build for {} on Android {}; a build is never fabricated or omitted",
                device.get("id").and_then(Value::as_str).unwrap_or("?"),
                os_version
            )
        })?;
        let model = device
            .get("uaModel")
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .or_else(|| device.get("id").and_then(Value::as_str))
            .unwrap_or("");
        let list_key = match browser_id {
            "chrome" => "chromeAndroid",
            "firefox" => "firefoxAndroid",
            "edge" => "edgeAndroid",
            "opera" => "operaAndroid",
            _ => return Err(format!("\"{browser_id}\" is not a catalog browser for Android")),
        };
        let meta = data.devices.get("meta");
        let versions = meta
            .and_then(|m| m.get("browserVersions"))
            .and_then(|b| b.get(list_key))
            .and_then(Value::as_array);
        if !versions.map_or(false, |vs| vs.iter().any(|v| v.as_str() == Some(browser_version))) {
            return Err(format!("the catalog has no {browser_id} version {browser_version} for Android"));
        }
        let compat = meta
            .and_then(|m| m.get("browserVersionCompatibility"))
            .and_then(|b| b.get(list_key))
            .and_then(|l| l.get(browser_version));
        if compat.is_none() {
            return Err(format!(
                "the catalog records no compatibility entry for {browser_id} {browser_version} on Android"
            ));
        }
        let head = format!(
            "Mozilla/5.0 (Linux; Android {os_version}; {model} Build/{build}) AppleWebKit/537.36 (KHTML, like Gecko) "
        );
        let ua = if browser_id == "chrome" {
            let rendered = match (&data.unified, &unified_template) {
                (Some(unified), Some(template)) => {
                    crate::unified::render_segment_version(unified, template, "Chrome", browser_version)
                        .ok_or_else(|| {
                            format!(
                                "the Chrome version \"{browser_version}\" cannot be rendered in the format template \"{}\" declares for its Chrome token",
                                template.get("id").and_then(Value::as_str).unwrap_or("")
                            )
                        })?
                }
                _ => browser_version.to_string(),
            };
            format!("{head}Chrome/{rendered} Mobile Safari/537.36")
        } else if browser_id == "firefox" {
            format!("Mozilla/5.0 (Android {os_version}; Mobile; rv:{browser_version}) Gecko/{browser_version} Firefox/{browser_version}")
        } else {
            if let Some(template) = &unified_template {
                return Err(format!(
                    "the unified catalog verifies template \"{}\" for android + {browser_id}, but no device-driven generation form is defined for it",
                    template.get("id").and_then(Value::as_str).unwrap_or("")
                ));
            }
            let engine = engine_version.filter(|e| !e.is_empty()).ok_or_else(|| {
                "engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied"
                    .to_string()
            })?;
            // The descriptor becomes this UA's Chromium token: it must be
            // a strictly well-formed version, never a malformed string.
            descriptor_major(Some(engine))?;
            let base = format!("{head}Chrome/{engine} Mobile Safari/537.36");
            if browser_id == "edge" {
                format!("{base} EdgA/{browser_version}")
            } else {
                format!("{base} OPR/{browser_version}")
            }
        };
        let verdict = judge_compatibility(compat, engine_version)?;
        return Ok(GeneratedUa { ua, application: verdict_application(verdict) });
    }

    Err(format!("unsupported platform: {}", if platform.is_empty() { "(none)" } else { platform }))
}

/// The earliest Chromium token major in a UA string ("Chrome/",
/// "Chromium/", "CriOS/"), mirroring the TypeScript token regex.
fn chromium_token_major(ua: &str) -> Option<u32> {
    let mut best: Option<(usize, &str)> = None;
    for prefix in ["Chrome/", "Chromium/", "CriOS/"] {
        if let Some(idx) = ua.find(prefix) {
            if best.map_or(true, |(b, _)| idx < b) {
                best = Some((idx, prefix));
            }
        }
    }
    let (idx, prefix) = best?;
    major_of(Some(&ua[idx + prefix.len()..]))
}

/// Re-derive the UA for an application-template selection — the Rust
/// mirror of generateVerifiedAppUa. Verified records only; the template's
/// literal tokens are never rewritten.
pub fn generate_app_ua(
    selection: &CatalogSelection,
    engine_version: Option<&str>,
) -> Result<GeneratedUa, String> {
    generate_app_ua_from(&bundled_data()?, selection, engine_version)
}

/// generate_app_ua against caller-supplied snapshot data
/// (Stage 2C).
pub fn generate_app_ua_from(
    data: &CatalogData,
    selection: &CatalogSelection,
    engine_version: Option<&str>,
) -> Result<GeneratedUa, String> {
    check_release(&data.release_id, selection)?;
    let template_id = selection
        .template_id
        .as_deref()
        .ok_or_else(|| "this selection does not name an application template".to_string())?;
    if selection.browser_id.is_some() || selection.browser_version.is_some() {
        return Err(
            "a mixed selection: an application template selection must not name a browser or browser version"
                .to_string(),
        );
    }
    let record = data
        .ua_templates
        .get("records")
        .and_then(Value::as_array)
        .and_then(|rs| rs.iter().find(|r| r.get("id").and_then(Value::as_str) == Some(template_id)))
        .ok_or_else(|| format!("the catalog has no template \"{template_id}\""))?;
    let status = record.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "verified" {
        return Err(format!(
            "template \"{template_id}\" is not verified (status: {status}); candidate templates are never generated"
        ));
    }
    let record_platform = record.get("platform").and_then(Value::as_str).unwrap_or("");
    if record_platform != selection.platform.as_deref().unwrap_or("") {
        return Err(format!(
            "template \"{template_id}\" is a {record_platform} template; the selection claims {}",
            selection.platform.as_deref().unwrap_or("(no platform)")
        ));
    }
    let template = record
        .get("template")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| format!("template \"{template_id}\" carries no template string"))?;
    if let Some(unresolved) = record.get("unresolved_slots").and_then(Value::as_array) {
        if !unresolved.is_empty() {
            let names: Vec<String> = unresolved.iter().filter_map(|u| u.as_str().map(str::to_string)).collect();
            return Err(format!("template \"{template_id}\" has unresolved slots: {}", names.join(", ")));
        }
    }
    // Substitute {slot} placeholders through the record's slots map.
    let mut ua = template.to_string();
    let mut names: Vec<String> = Vec::new();
    {
        let bytes = template.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'{' {
                let mut j = i + 1;
                while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                    j += 1;
                }
                if j > i + 1 && j < bytes.len() && bytes[j] == b'}' {
                    let name = &template[i + 1..j];
                    if !names.iter().any(|n| n == name) {
                        names.push(name.to_string());
                    }
                    i = j;
                }
            }
            i += 1;
        }
    }
    for name in &names {
        let path = record
            .get("slots")
            .and_then(|s| s.get(name))
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .ok_or_else(|| format!("template \"{template_id}\" slot {{{name}}} has no catalog source"))?;
        let mut value: Option<&Value> = Some(&data.devices);
        for part in path.split('.') {
            value = value.and_then(|v| v.get(part));
        }
        let resolved = value
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| format!("template \"{template_id}\" slot {{{name}}} cannot be resolved from the catalog ({path})"))?;
        ua = ua.replace(&format!("{{{name}}}"), resolved);
    }
    // Engine eligibility, the H2 rule, against the explicit descriptor.
    if let Some(token_major) = chromium_token_major(&ua) {
        let installed = descriptor_major(engine_version)?;
        if token_major != installed {
            return Err(format!(
                "engine major mismatch: the template's Chromium major is {token_major}, the installed engine is {installed}"
            ));
        }
    }
    Ok(GeneratedUa { ua, application: Application::Eligible })
}

/// The write-boundary catalog check. Ok when the profile carries no
/// catalog selection, when the applicable baseline matches the
/// re-derived UA byte-for-byte, or when the manual-override safeguard
/// says no catalog comparison applies. Err with a diagnostic otherwise —
/// the caller fails the write closed.
pub fn check_catalog(
    stored_user_agent: &str,
    ua_config: &Value,
    engine_version: Option<&str>,
) -> Result<(), String> {
    check_catalog_from(&bundled_data()?, stored_user_agent, ua_config, engine_version)
}

/// The write-boundary catalog check against caller-supplied
/// snapshot data (Stage 2C): identical policy to check_catalog,
/// with re-derivation bound to `data` — the active verified
/// snapshot the app resolved from its catalog store.
pub fn check_catalog_from(
    data: &CatalogData,
    stored_user_agent: &str,
    ua_config: &Value,
    engine_version: Option<&str>,
) -> Result<(), String> {
    if classify(Some(ua_config)) == UaClass::Invalid {
        return Err("the stored ua_config is malformed".to_string());
    }
    let selected = match ua_config.get("selected") {
        None | Some(Value::Null) => return Ok(()),
        Some(v) => v,
    };
    let selection = CatalogSelection::from_value(selected)?;
    let is_override = ua_config.get("custom_override") == Some(&Value::Bool(true));
    let target: &str = if is_override {
        match ua_config.get("override_base") {
            Some(base) if base.is_object() => {
                if base.get("source").and_then(Value::as_str) != Some("catalog") {
                    // Donor / stored / engine-default baseline: no catalog
                    // comparison; provenance semantics are preserved.
                    return Ok(());
                }
                base.get("user_agent")
                    .and_then(Value::as_str)
                    .filter(|u| !u.is_empty())
                    .ok_or_else(|| "the catalog override baseline is malformed".to_string())?
            }
            // A manual override without a baseline has nothing catalog-
            // derived to compare against.
            _ => return Ok(()),
        }
    } else {
        stored_user_agent
    };
    let derived = if selection.template_id.is_some() {
        generate_app_ua_from(data, &selection, engine_version)?
    } else {
        generate_browser_ua_from(data, &selection, engine_version)?
    };
    if derived.ua != target {
        return Err(
            "the user agent does not match the UA derived from the catalog selection; the selection may be stale or the UA was changed outside the catalog flow"
                .to_string(),
        );
    }
    Ok(())
}
