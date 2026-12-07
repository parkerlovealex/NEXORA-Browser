//! Stage 2C (v2.3.0) — the write boundary against caller-supplied
//! snapshot data: the unified-engine port and the materialization
//! pairing resolution, exercised through check_catalog_from /
//! generate_browser_ua_from over a synthetic unified snapshot in
//! the published dataset's real shapes (the same shapes the
//! TypeScript synthetic suite uses). The published sequence 5/6
//! datasets themselves are exercised against this boundary in the
//! installed app by the windows-profile-integration rig; the
//! TypeScript real-artifact suites prove the TS mirror against
//! them directly.

use serde_json::{json, Value};
use ua_validation::catalog::{
    check_catalog_from, generate_browser_ua_from, CatalogData, CatalogSelection,
};
use ua_validation::unified::{generate_unified_ua, UnifiedInputs};

const RELEASE: &str = "2099.01.01.1";

fn seg(overrides: Value) -> Value {
    let mut base = json!({
        "segment_id": "s00", "kind": "literal", "text": null, "token_name": null,
        "roles": [], "version_source": "none", "version_group_id": null,
        "version_format": null, "frozen_value": null, "platform_token_id": null,
        "joiner": null,
    });
    base.as_object_mut().unwrap().extend(overrides.as_object().unwrap().clone());
    base
}
fn lit(id: &str, text: &str) -> Value {
    seg(json!({"segment_id": id, "kind": "literal", "text": text}))
}
fn plat(id: &str, pt: &str, fmt: &str) -> Value {
    seg(json!({"segment_id": id, "kind": "platform", "roles": ["platform"],
               "version_source": "os_version_token", "version_format": fmt, "platform_token_id": pt}))
}
fn tok(id: &str, name: &str, source: &str, extra: Value) -> Value {
    let mut s = seg(json!({"segment_id": id, "kind": "token", "token_name": name,
                           "joiner": "/", "version_source": source}));
    s.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    s
}
fn frozen(id: &str, name: &str, value: &str) -> Value {
    tok(id, name, "frozen_literal", json!({"roles": ["compatibility"], "version_format": "frozen-literal", "frozen_value": value}))
}

fn unified_dataset() -> Value {
    let win_plat = plat("s02", "pt.windows.win64-x64", "nt-version");
    let chrome_seq = json!([
        lit("s01", "Mozilla/5.0 ("), win_plat.clone(), lit("s03", ") "),
        frozen("s04", "AppleWebKit", "537.36"), lit("s05", " (KHTML, like Gecko) "),
        tok("s06", "Chrome", "browser_version", json!({"roles": ["browser-version", "engine-version"], "version_format": "reduced-major"})),
        lit("s07", " "), frozen("s08", "Safari", "537.36"),
    ]);
    let edge_seq = json!([
        lit("s01", "Mozilla/5.0 ("), win_plat.clone(), lit("s03", ") "),
        frozen("s04", "AppleWebKit", "537.36"), lit("s05", " (KHTML, like Gecko) "),
        tok("s06", "Chrome", "engine_version", json!({"roles": ["engine-version"], "version_format": "reduced-major"})),
        lit("s07", " "), frozen("s08", "Safari", "537.36"), lit("s09", " "),
        tok("s10", "Edg", "browser_version", json!({"roles": ["browser-version"], "version_format": "full"})),
    ]);
    let opera_seq = json!([
        lit("s01", "Mozilla/5.0 ("), win_plat.clone(), lit("s03", ") "),
        frozen("s04", "AppleWebKit", "537.36"), lit("s05", " (KHTML, like Gecko) "),
        tok("s06", "Chrome", "engine_version", json!({"roles": ["engine-version"], "version_format": "reduced-major"})),
        lit("s07", " "), frozen("s08", "Safari", "537.36"), lit("s09", " "),
        tok("s10", "OPR", "browser_version", json!({"roles": ["browser-version"], "version_format": "reduced-major"})),
    ]);
    let tpl = |overrides: Value| {
        let mut base = json!({
            "variant": null, "scope_status": "active", "actual_os_version": "10",
            "ua_os_version_token": "10.0", "fixture": null, "provenance": {},
        });
        base.as_object_mut().unwrap().extend(overrides.as_object().unwrap().clone());
        base
    };
    json!({
        "dataset": {
            "catalog_version": RELEASE, "schema_version": 1,
            "verified_template_count": 3, "candidate_count": 1,
            "deferred_template_count": 1, "total_known_combinations": 5,
        },
        "sections": {
            "operating_systems": [{"id": "windows"}],
            "browsers": [{"id": "chrome"}, {"id": "edge"}, {"id": "opera"}, {"id": "yandex"}],
            "platform_tokens": [
                {"id": "pt.windows.win64-x64", "os_id": "windows",
                 "token_text": "Windows NT {os_version_token}; Win64; x64",
                 "os_version_token_format": "nt-version"},
            ],
            "ua_templates": [
                tpl(json!({"id": "tpl.windows.chrome", "os_id": "windows", "browser_id": "chrome",
                           "platform_token_id": "pt.windows.win64-x64", "engine_family": "blink",
                           "token_sequence": chrome_seq})),
                tpl(json!({"id": "tpl.windows.edge", "os_id": "windows", "browser_id": "edge",
                           "platform_token_id": "pt.windows.win64-x64", "engine_family": "blink",
                           "token_sequence": edge_seq,
                           "fixture": {"ua_string": EDGE_UA, "browser_version": "158.0.0.0",
                                       "engine_version": "158.0.0.0", "os_version_token": "10.0"}})),
                tpl(json!({"id": "tpl.windows.opera", "os_id": "windows", "browser_id": "opera",
                           "platform_token_id": "pt.windows.win64-x64", "engine_family": "blink",
                           "token_sequence": opera_seq,
                           "fixture": {"ua_string": OPERA_UA, "browser_version": "140.0.0.0",
                                       "engine_version": "157.0.0.0", "os_version_token": "10.0"}})),
                tpl(json!({"id": "tpl.ipad.safari", "os_id": "ios-ipad", "browser_id": "safari",
                           "platform_token_id": "pt.windows.win64-x64", "engine_family": "webkit",
                           "scope_status": "deferred", "token_sequence": chrome_seq})),
            ],
            "version_mappings": [
                {"template_id": "tpl.windows.chrome", "coupling": ["same-value-two-tokens"], "version_groups": []},
                {"template_id": "tpl.windows.edge", "coupling": ["independent"], "version_groups": []},
                {"template_id": "tpl.windows.opera", "coupling": ["independent"], "version_groups": []},
                {"template_id": "tpl.ipad.safari", "coupling": ["frozen-engine"], "version_groups": []},
            ],
            "webgl_references": [], "screen_references": [], "hardware_references": [],
            "exclusions": [
                {"id": "excl.combo.windows.safari", "exclusion_kind": "combination",
                 "os_id": "windows", "browser_slug": "safari", "materialization_prohibited": true},
            ],
            "version_sources": [],
            "candidate_examples": [
                {"id": "cand.android.edge", "os_id": "android", "browser_id": "edge"},
            ],
        },
    })
}

const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const EDGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";
const OPERA_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0";

fn data() -> CatalogData {
    CatalogData {
        release_id: RELEASE.to_string(),
        desktop: json!({"catalogReleaseId": RELEASE, "platforms": {}}),
        devices: json!({"meta": {"catalogReleaseId": RELEASE}, "android": []}),
        ua_templates: json!({"catalogReleaseId": RELEASE, "records": []}),
        unified: Some(unified_dataset()),
    }
}

fn selection(browser_id: &str, browser_version: &str) -> CatalogSelection {
    CatalogSelection {
        catalog_release_id: Some(RELEASE.to_string()),
        platform: Some("windows".to_string()),
        device_id: None,
        browser_id: Some(browser_id.to_string()),
        browser_version: Some(browser_version.to_string()),
        template_id: None,
    }
}

fn cfg(sel: &CatalogSelection) -> Value {
    json!({
        "schema_version": 1, "mode": "browser", "custom_override": false,
        "selected": {
            "catalog_release_id": sel.catalog_release_id,
            "platform": sel.platform,
            "device_id": sel.device_id,
            "browser_id": sel.browser_id,
            "browser_version": sel.browser_version,
            "template_id": sel.template_id,
        },
    })
}

#[test]
fn unified_boundary_accepts_the_recorded_edge_pairing() {
    let d = data();
    let sel = selection("edge", "158.0.0.0");
    assert!(check_catalog_from(&d, EDGE_UA, &cfg(&sel), Some("158.0.0.0")).is_ok());
    // A tampered UA does not re-derive.
    let tampered = EDGE_UA.replace("Edg/158", "Edg/157");
    assert!(check_catalog_from(&d, &tampered, &cfg(&sel), Some("158.0.0.0")).is_err());
    // The recorded engine (158) against another installed engine fails H2.
    assert!(check_catalog_from(&d, EDGE_UA, &cfg(&sel), Some("159.0.0.0")).is_err());
}

#[test]
fn unified_boundary_resolves_opera_browser_and_engine_independently() {
    let d = data();
    let sel = selection("opera", "140.0.0.0");
    let derived = generate_browser_ua_from(&d, &sel, Some("157.0.0.0")).expect("opera derives");
    assert_eq!(derived.ua, OPERA_UA);
    assert!(check_catalog_from(&d, OPERA_UA, &cfg(&sel), Some("157.0.0.0")).is_ok());
    // An unpaired browser version fails closed — never inferred.
    let unpaired = selection("opera", "141.0.0.0");
    let err = generate_browser_ua_from(&d, &unpaired, Some("157.0.0.0")).unwrap_err();
    assert!(err.contains("never inferred"), "{err}");
}

#[test]
fn unified_boundary_chrome_same_value_and_stale_release() {
    let d = data();
    let sel = selection("chrome", "158.0.7871.0");
    let derived = generate_browser_ua_from(&d, &sel, Some("158.0.0.0")).expect("chrome derives");
    assert_eq!(derived.ua, CHROME_UA);
    // A selection naming another release is stale against this data.
    let mut stale = selection("chrome", "158.0.7871.0");
    stale.catalog_release_id = Some("2026.12.05.2".to_string());
    let err = generate_browser_ua_from(&d, &stale, Some("158.0.0.0")).unwrap_err();
    assert!(err.contains("stale selection"), "{err}");
}

#[test]
fn unified_engine_rejects_candidates_deferred_excluded_and_unmapped() {
    let d = data();
    let unified = d.unified.as_ref().unwrap();
    let inputs = UnifiedInputs {
        browser_version: Some("1.0".to_string()),
        engine_version: Some("1.0".to_string()),
        os_version_token: None,
    };
    let err = generate_unified_ua(unified, "cand.android.edge", &inputs).unwrap_err();
    assert!(err.contains("candidate example"), "{err}");
    let err = generate_unified_ua(unified, "tpl.ipad.safari", &inputs).unwrap_err();
    assert!(err.contains("deferred"), "{err}");
    // The excluded combination cannot resolve.
    let err = ua_validation::unified::resolve_unified_template(unified, "windows", "safari")
        .unwrap_err();
    assert!(err.contains("excluded"), "{err}");
    // A dataset stripped of a required mapping fails closed.
    let mut stripped = unified_dataset();
    stripped["sections"]["version_mappings"] = json!([]);
    let err = generate_unified_ua(
        &stripped,
        "tpl.windows.chrome",
        &UnifiedInputs {
            browser_version: Some("158.0.0.0".to_string()),
            engine_version: None,
            os_version_token: None,
        },
    )
    .unwrap_err();
    assert!(err.contains("no version mapping"), "{err}");
}
