//! Phase 5.4.2.4 tests: the embedded catalog snapshot verifies against
//! its pins, the Rust generator agrees with the TypeScript generator on
//! the shared golden fixtures (ua-generator-fixtures.json — the SAME file
//! the TypeScript suite consumes), and the write-boundary check enforces
//! the manual-override safeguard matrix.

use serde_json::{json, Value};
use ua_validation::catalog::{
    check_catalog, generate_app_ua, generate_browser_ua, verify_bundled_snapshot, Application,
    CatalogSelection,
};

const GOLDEN: &str = include_str!("../../../src/entities/profile/lib/ua-generator-fixtures.json");

fn selection_of(v: &Value) -> CatalogSelection {
    CatalogSelection::from_value(v).expect("fixture selection parses")
}

#[test]
fn bundled_snapshot_verifies_against_pins() {
    verify_bundled_snapshot().expect("embedded snapshot must verify");
}

#[test]
fn golden_fixtures_match_typescript() {
    let doc: Value = serde_json::from_str(GOLDEN).expect("fixtures parse");
    let fixtures = doc["fixtures"].as_array().expect("fixtures array");
    assert_eq!(fixtures.len(), 14, "the shared generator fixture set has 14 cases");
    for fixture in fixtures {
        let id = fixture["id"].as_str().unwrap_or("?");
        let selection = selection_of(&fixture["selection"]);
        let engine = fixture["engineVersion"].as_str();
        let res = if fixture["kind"].as_str() == Some("app") {
            generate_app_ua(&selection, engine)
        } else {
            generate_browser_ua(&selection, engine)
        };
        let expected = &fixture["expected"];
        if expected["outcome"].as_str() == Some("rejected") {
            let err = res.expect_err(&format!("fixture {id}: expected rejection"));
            let needle = expected["errorIncludes"].as_str().unwrap_or("");
            assert!(
                err.contains(needle),
                "fixture {id}: error \"{err}\" should mention \"{needle}\""
            );
        } else {
            let got = res.unwrap_or_else(|e| panic!("fixture {id}: expected generation, got error: {e}"));
            assert_eq!(got.ua, expected["ua"].as_str().unwrap_or(""), "fixture {id}: UA bytes");
            let application = match got.application {
                Application::Eligible => "eligible",
                Application::NotApplicable => "not-applicable",
            };
            assert_eq!(application, expected["application"].as_str().unwrap_or(""), "fixture {id}: application");
        }
    }
}

const CHROME_158_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const FACEBOOK_UA: &str = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/588.0.0.42.55;IABMV/1;]";

fn browser_cfg() -> Value {
    json!({
        "schema_version": 1,
        "mode": "browser",
        "selected": {
            "catalog_release_id": "2026.11.28.3",
            "platform": "windows",
            "device_id": null,
            "browser_id": "chrome",
            "browser_version": "158.0.0.0",
            "template_id": null
        }
    })
}

#[test]
fn boundary_normal_selection_must_match() {
    let cfg = browser_cfg();
    assert!(check_catalog(CHROME_158_UA, &cfg, Some("158.0.0.0")).is_ok());
    // A tampered effective UA is rejected.
    let tampered = CHROME_158_UA.replace("Chrome/158", "Chrome/157");
    assert!(check_catalog(&tampered, &cfg, Some("158.0.0.0")).is_err());
    // An unknown engine cannot pass a catalog selection.
    assert!(check_catalog(CHROME_158_UA, &cfg, None).is_err());
    // A mismatched engine cannot pass either.
    assert!(check_catalog(CHROME_158_UA, &cfg, Some("159.0.0.0")).is_err());
}

#[test]
fn boundary_stale_release_is_rejected() {
    let mut cfg = browser_cfg();
    cfg["selected"]["catalog_release_id"] = json!("2026.11.28.2");
    assert!(check_catalog(CHROME_158_UA, &cfg, Some("158.0.0.0")).is_err());
}

#[test]
fn boundary_verified_template_must_match() {
    let cfg = json!({
        "schema_version": 1,
        "mode": "application",
        "selected": {
            "catalog_release_id": "2026.11.28.3",
            "platform": "android",
            "device_id": null,
            "browser_id": null,
            "browser_version": null,
            "template_id": "facebook-android-fb4a-observed-2026-v1"
        }
    });
    assert!(check_catalog(FACEBOOK_UA, &cfg, Some("158.0.0.0")).is_ok());
    assert!(check_catalog(FACEBOOK_UA, &cfg, Some("159.0.0.0")).is_err());
    assert!(check_catalog(FACEBOOK_UA, &cfg, None).is_err());
}

#[test]
fn boundary_candidate_template_is_rejected() {
    let cfg = json!({
        "schema_version": 1,
        "mode": "application",
        "selected": {
            "catalog_release_id": "2026.11.28.3",
            "platform": "android",
            "device_id": null,
            "browser_id": null,
            "browser_version": null,
            "template_id": "instagram-android-appua-kt-v1"
        }
    });
    assert!(check_catalog("anything", &cfg, Some("158.0.0.0")).is_err());
}

#[test]
fn boundary_manual_override_compares_only_catalog_baselines() {
    // Catalog baseline: the baseline must match the re-derived UA; the
    // override text itself is free.
    let mut cfg = browser_cfg();
    cfg["custom_override"] = json!(true);
    cfg["override_base"] = json!({ "user_agent": CHROME_158_UA, "source": "catalog" });
    assert!(check_catalog("Mozilla/5.0 (user's own override)", &cfg, Some("158.0.0.0")).is_ok());
    cfg["override_base"] = json!({ "user_agent": "Mozilla/5.0 (stale baseline)", "source": "catalog" });
    assert!(check_catalog("Mozilla/5.0 (user's own override)", &cfg, Some("158.0.0.0")).is_err());
    // Donor baseline: no catalog comparison at all.
    cfg["override_base"] = json!({ "user_agent": "Mozilla/5.0 (donor)", "source": "donor" });
    assert!(check_catalog("Mozilla/5.0 (user's own override)", &cfg, Some("158.0.0.0")).is_ok());
    // No baseline: nothing to compare.
    let mut cfg2 = browser_cfg();
    cfg2["custom_override"] = json!(true);
    assert!(check_catalog("Mozilla/5.0 (user's own override)", &cfg2, Some("158.0.0.0")).is_ok());
}

#[test]
fn boundary_no_selection_is_untouched() {
    let legacy = json!({ "schema_version": 1, "mode": "browser", "selected": null });
    assert!(check_catalog("Mozilla/5.0 (anything at all)", &legacy, None).is_ok());
    let no_block = json!(null);
    assert!(check_catalog("Mozilla/5.0 (anything at all)", &no_block, None).is_ok());
}

/// Correction regression (5.4.2.4 review, Finding 1): a malformed engine
/// descriptor must never pass — the whole descriptor must be a dotted
/// numeric version, exactly as the TypeScript catalog rule requires.
/// Leading-digit extraction would wrongly accept "158.x" as engine 158.
#[test]
fn malformed_engine_descriptors_never_pass() {
    let cfg = browser_cfg();
    for bad in ["158.x", "158-beta", "158.0.0.0-beta", "v158", "unknown", "", "  "] {
        assert!(
            check_catalog(CHROME_158_UA, &cfg, Some(bad)).is_err(),
            "browser path must reject descriptor {bad:?}"
        );
    }
    // The application-template path applies the same strict rule.
    let app_cfg = json!({
        "schema_version": 1,
        "mode": "application",
        "selected": {
            "catalog_release_id": "2026.11.28.3",
            "platform": "android",
            "device_id": null,
            "browser_id": null,
            "browser_version": null,
            "template_id": "facebook-android-fb4a-observed-2026-v1"
        }
    });
    for bad in ["158.x", "158-beta", "unknown"] {
        assert!(
            check_catalog(FACEBOOK_UA, &app_cfg, Some(bad)).is_err(),
            "app path must reject descriptor {bad:?}"
        );
    }
    // Android Edge consumes the descriptor as its Chromium token: a
    // malformed descriptor must fail generation itself.
    let edge_selection = CatalogSelection {
        catalog_release_id: Some("2026.11.28.3".to_string()),
        platform: Some("android".to_string()),
        device_id: Some("galaxy-s24".to_string()),
        browser_id: Some("edge".to_string()),
        browser_version: Some("158.0.4370.33".to_string()),
        template_id: None,
    };
    assert!(generate_browser_ua(&edge_selection, Some("159.x")).is_err());
    assert!(generate_browser_ua(&edge_selection, Some("159.0.0.0")).is_ok());
}

/// Phase 4.3c.7 Item 3: the write boundary refuses EVERY candidate
/// record in the bundled catalog, not only the Instagram case above —
/// through check_catalog (the persistence path) and through
/// generate_app_ua addressed directly by id. The refusal is the
/// not-verified rule itself, byte-for-byte, and never depends on the
/// stored UA offered with the selection.
#[test]
fn boundary_every_candidate_template_is_rejected() {
    const CANDIDATES: [(&str, &str); 11] = [
        ("facebook-android-appua-kt-v1", "android"),
        ("facebook-android-motorola-script-v1", "android"),
        ("facebook-android-samsung-script-v1", "android"),
        ("facebook-ios-appua-kt-v1", "ios"),
        ("facebook-ios-script-v1", "ios"),
        ("instagram-android-appua-kt-v1", "android"),
        ("instagram-android-motorola-script-v1", "android"),
        ("instagram-android-samsung-script-v1", "android"),
        ("instagram-ios-appua-kt-v1", "ios"),
        ("instagram-ios-script-v1", "ios"),
        ("messenger-android-appua-kt-v1", "android"),
    ];
    for (id, platform) in CANDIDATES {
        let expected =
            format!("template \"{id}\" is not verified (status: candidate); candidate templates are never generated");
        let cfg = json!({
            "schema_version": 1,
            "mode": "application",
            "selected": {
                "catalog_release_id": "2026.11.28.3",
                "platform": platform,
                "device_id": null,
                "browser_id": null,
                "browser_version": null,
                "template_id": id
            }
        });
        let err = check_catalog("anything", &cfg, Some("158.0.0.0"))
            .expect_err(&format!("candidate {id} must fail the write boundary"));
        assert_eq!(err, expected, "candidate {id}: the boundary refusal is the not-verified rule");
        let selection = CatalogSelection {
            catalog_release_id: Some("2026.11.28.3".to_string()),
            platform: Some(platform.to_string()),
            device_id: None,
            browser_id: None,
            browser_version: None,
            template_id: Some(id.to_string()),
        };
        let err = generate_app_ua(&selection, Some("158.0.0.0"))
            .expect_err(&format!("candidate {id} must never generate"));
        assert_eq!(err, expected, "candidate {id}: the generator refusal is the not-verified rule");
    }
}

/// Phase 4.3c.7 Item 3: a stored UA that differs from the verified
/// template's derived bytes is rejected at the boundary even when the
/// engine matches — materialization is byte-exact, not approximate.
#[test]
fn boundary_verified_template_with_tampered_ua_is_rejected() {
    let cfg = json!({
        "schema_version": 1,
        "mode": "application",
        "selected": {
            "catalog_release_id": "2026.11.28.3",
            "platform": "android",
            "device_id": null,
            "browser_id": null,
            "browser_version": null,
            "template_id": "facebook-android-fb4a-observed-2026-v1"
        }
    });
    let tampered = FACEBOOK_UA.replace("FBAV/588.0.0.42.55", "FBAV/588.0.0.42.56");
    assert!(check_catalog(&tampered, &cfg, Some("158.0.0.0")).is_err());
    assert!(check_catalog(FACEBOOK_UA, &cfg, Some("158.0.0.0")).is_ok());
}
