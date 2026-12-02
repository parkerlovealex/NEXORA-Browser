//! Parity tests against the shared validation fixtures — the SAME file the
//! TypeScript validator is tested with (Phase 4.3c.2). If the two
//! implementations ever disagree, this test or its TypeScript twin fails.

use serde_json::Value;
use ua_validation::{validate, Severity, ValidationInput};

const FIXTURES: &str = include_str!("../../../src/entities/profile/lib/ua-validation-fixtures.json");

fn input_of(case: &Value) -> ValidationInput {
    let input = &case["input"];
    let screen = match (input["screen"]["w"].as_u64(), input["screen"]["h"].as_u64()) {
        (Some(w), Some(h)) => Some((w as u32, h as u32)),
        _ => None,
    };
    ValidationInput {
        user_agent: input["userAgent"].as_str().unwrap_or("").to_string(),
        client_hints: if input["clientHints"].is_null() { None } else { Some(input["clientHints"].clone()) },
        ua_config: if input["uaConfig"].is_null() { None } else { Some(input["uaConfig"].clone()) },
        profile_os: input["profileOs"].as_str().map(str::to_string),
        engine_major: input["engineMajor"].as_u64().map(|n| n as u32),
        screen,
    }
}

#[test]
fn shared_fixtures_match_typescript() {
    let doc: Value = serde_json::from_str(FIXTURES).expect("fixtures parse");
    let cases = doc["cases"].as_array().expect("cases array");
    assert_eq!(cases.len(), 22, "the shared fixture set has 22 cases");
    for case in cases {
        let name = case["name"].as_str().unwrap_or("?");
        let got: Vec<Value> = validate(&input_of(case))
            .iter()
            .map(|f| {
                serde_json::json!({
                    "code": f.code,
                    "severity": match f.severity { Severity::Error => "error", Severity::Warning => "warning" },
                })
            })
            .collect();
        assert_eq!(got, case["expect"].as_array().unwrap().clone(), "fixture: {}", name);
    }
}

#[test]
fn every_finding_has_a_message() {
    let doc: Value = serde_json::from_str(FIXTURES).expect("fixtures parse");
    for case in doc["cases"].as_array().unwrap() {
        for f in validate(&input_of(case)) {
            assert!(f.message.len() > 10, "finding {} must explain itself", f.code);
        }
    }
}

/// Phase 5.4.2.2 parser parity: every iOS browser is WebKit, with the
/// parsed version number preserved. Mirrors the TypeScript parser tests.
#[test]
fn ios_browsers_parse_as_webkit() {
    use ua_validation::parse_user_agent;
    let crios = parse_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.8127.86 Mobile/15E148 Safari/604.1");
    assert_eq!(crios.family, Some("webkit"));
    assert_eq!(crios.major, Some(158));
    assert_eq!(crios.platform, Some("ios"));
    let edgios = parse_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/158.0.4370.33 Mobile/15E148 Safari/605.1.15");
    assert_eq!(edgios.family, Some("webkit"));
    assert_eq!(edgios.major, Some(158));
    let fxios = parse_user_agent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/161.0 Mobile/15E148 Safari/605.1.15");
    assert_eq!(fxios.family, Some("webkit"));
    assert_eq!(fxios.major, Some(161));
    // Regression: the same brands off iOS keep their engine families.
    let android_chrome = parse_user_agent("Mozilla/5.0 (Linux; Android 17; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.33 Mobile Safari/537.36");
    assert_eq!(android_chrome.family, Some("chromium"));
    let desktop_firefox = parse_user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0");
    assert_eq!(desktop_firefox.family, Some("gecko"));
}
