//! Parity proof for the profile classifier: the Rust `classify` must agree
//! with the TypeScript `classifyUa` on every case of the shared fixture
//! file — the same contract pattern as `fixtures.rs` for validation.

use serde_json::Value;
use ua_validation::classifier::{classify, UaClass};

const FIXTURES: &str = include_str!("../../../src/entities/profile/lib/ua-classifier-fixtures.json");

fn class_name(c: UaClass) -> &'static str {
    match c {
        UaClass::Legacy => "legacy",
        UaClass::Normal => "normal",
        UaClass::ManualOverride => "manual-override",
        UaClass::Invalid => "invalid",
    }
}

#[test]
fn classifier_fixtures_match_typescript() {
    let doc: Value = serde_json::from_str(FIXTURES).expect("fixtures parse");
    let cases = doc["cases"].as_array().expect("cases array");
    assert_eq!(cases.len(), 21, "fixture count drifted from the TS suite");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let present = case["present"].as_bool().unwrap();
        let got = if present {
            classify(Some(&case["ua_config"]))
        } else {
            classify(None)
        };
        assert_eq!(
            class_name(got),
            case["expect"].as_str().unwrap(),
            "case: {name}"
        );
    }
}
