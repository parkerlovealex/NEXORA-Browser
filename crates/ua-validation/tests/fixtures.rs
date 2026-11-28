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
    assert_eq!(cases.len(), 12, "the shared fixture set has 12 cases");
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
