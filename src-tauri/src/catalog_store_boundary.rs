//! Active-snapshot resolution for the profile-write boundary
//! (v2.3.0 Stage 2C).
//!
//! The frontend generates and regenerates catalog UAs against the
//! ACTIVE verified snapshot — the bundled catalog, or a downloaded
//! release the staging pipeline signature-verified and activated.
//! The write boundary must re-derive against the same data. The
//! bundled check (ua_validation::catalog::check_catalog) covers
//! selections naming the bundled release; this module covers the
//! rest: given the release a selection names, it finds that
//! release's stored snapshot — the current pointer's target or the
//! rollback pointer's target, the only snapshots the store keeps —
//! and re-verifies it end to end before handing its data to the
//! boundary:
//!
//!   1. the manifest's detached Ed25519 signature verifies against
//!      a compiled-in trusted key slot, over the manifest's
//!      canonical JSON form, and the manifest bytes ARE that
//!      canonical form (the verifySignedCatalogManifest contract);
//!   2. every artifact the signed manifest lists is present, with
//!      exactly the listed size and SHA-256;
//!   3. the artifacts agree with the manifest and each other —
//!      release identity, data versions, schema versions (the
//!      validateCatalogSnapshot core's agreement checks);
//!   4. a listed unified dataset additionally passes its internal
//!      checksum recomputation, and a listed grouped index's
//!      stored bytes hash to the signed manifest entry (its
//!      structural validation is the staging pipeline's native
//!      attestation; the boundary never consumes the index).
//!
//! The deep structural schemas the TypeScript loader also runs
//! are not re-run here: the derivation itself fails closed on any
//! field it needs and does not find in the recorded shape, and the
//! bytes it reads are bound byte-for-byte to the signed manifest
//! by step 2. Anything that does not fully verify is simply not
//! available to the boundary, and the write fails closed.
//!
//! Trust rules mirror the launch resolver: the bundled-state
//! pointer marker is authoritative, a snapshot is trusted only
//! through its verified signature — never through its presence on
//! disk alone — and the key slots are the same public keys the
//! frontend compiles in (catalogKeys.ts). Only public keys live
//! here.

use base64::Engine as _;
use serde_json::Value;
use sha2::{Digest, Sha256};
use ua_validation::catalog::CatalogData;

use crate::catalog_store;

/// One trusted catalog signing key slot (catalogKeys.ts mirror).
struct KeySlot {
    key_id: &'static str,
    public_key_base64: &'static str,
}

const KEY_SLOTS: &[KeySlot] = &[KeySlot {
    key_id: "nexora-catalog-1",
    public_key_base64: "rX3KuDDgiworoiYGN1zM8PxniW0KTaO763uatWBcLSk=",
}];

const MANIFEST_FILE: &str = "catalog-manifest.json";
const SIGNATURE_FILE: &str = "catalog-manifest.sig";
const MAX_MANIFEST_BYTES: usize = 1 << 20;
const MAX_ENVELOPE_BYTES: usize = 16 * 1024;

/* ---------------- canonical JSON (catalogVerify mirror) -------- */

/// The canonical JSON form: object keys sorted, no whitespace,
/// strings escaped exactly as JSON.stringify escapes them. Returns
/// None for a non-finite number (serde_json cannot hold one, so
/// this is unreachable for parsed input, kept for parity).
fn canonical_json(value: &Value) -> Option<String> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Some(out)
}

fn write_canonical(value: &Value, out: &mut String) -> Option<()> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return None;
                }
            }
            out.push_str(&n.to_string());
        }
        Value::String(s) => write_json_string(s, out),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_json_string(key, out);
                out.push(':');
                write_canonical(&map[*key], out)?;
            }
            out.push('}');
        }
    }
    Some(())
}

fn write_json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

/* ---------------- signature verification ----------------------- */

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Verify a manifest against its detached signature envelope
/// (the verifySignedCatalogManifest contract, in the same order).
/// Returns the parsed manifest on success.
fn verify_signed_manifest(
    manifest_bytes: &[u8],
    envelope_bytes: &[u8],
    slots: &[KeySlot],
) -> Option<Value> {
    if manifest_bytes.is_empty() || manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    if envelope_bytes.is_empty() || envelope_bytes.len() > MAX_ENVELOPE_BYTES {
        return None;
    }
    let manifest_text = std::str::from_utf8(manifest_bytes).ok()?;
    let envelope_text = std::str::from_utf8(envelope_bytes).ok()?;
    let manifest: Value = serde_json::from_str(manifest_text).ok()?;
    if !manifest.is_object() {
        return None;
    }
    // The manifest bytes must BE the canonical form of their
    // content — this also refuses duplicate keys and any
    // non-canonical number or string spelling.
    let canonical = canonical_json(&manifest)?;
    if canonical.as_bytes() != manifest_bytes {
        return None;
    }
    let envelope: Value = serde_json::from_str(envelope_text).ok()?;
    if !envelope.is_object() {
        return None;
    }
    if envelope.get("algorithm").and_then(Value::as_str) != Some("ed25519") {
        return None;
    }
    let key_id = envelope.get("key_id").and_then(Value::as_str).filter(|k| !k.is_empty())?;
    let signature_b64 = envelope.get("signature").and_then(Value::as_str)?;
    let signature_bytes = base64::engine::general_purpose::STANDARD
        .decode(signature_b64)
        .ok()?;
    if signature_bytes.len() != 64 {
        return None;
    }
    let signing = manifest.get("signing")?;
    if !signing.is_object() {
        return None;
    }
    if signing.get("keyId").and_then(Value::as_str) != Some(key_id) {
        return None;
    }
    let slot = slots.iter().find(|s| s.key_id == key_id)?;
    let public_key_bytes = base64::engine::general_purpose::STANDARD
        .decode(slot.public_key_base64)
        .ok()?;
    if public_key_bytes.len() != 32 {
        return None;
    }
    // The signed message is domain-separated from every other
    // Ed25519 use in the system: the separator string, a zero
    // byte, then the canonical manifest bytes. Verification uses
    // ring — the Ed25519 verifier already in this crate's
    // dependency tree (extension CRX3 signatures) — so the
    // boundary adds no new dependency.
    let mut message = Vec::with_capacity(DOMAIN_SEPARATOR.len() + 1 + canonical.len());
    message.extend_from_slice(DOMAIN_SEPARATOR.as_bytes());
    message.push(0);
    message.extend_from_slice(canonical.as_bytes());
    let public_key =
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &public_key_bytes);
    public_key.verify(&message, &signature_bytes).ok()?;
    // Post-verification manifest schema (the same layer of
    // verifySignedCatalogManifest): the signing block must claim
    // what the envelope proved, and the release classification
    // must be a known one — a removal-bearing release must carry
    // well-formed breaking changes.
    if signing.get("status").and_then(Value::as_str) != Some("signed") {
        return None;
    }
    if signing.get("algorithm").and_then(Value::as_str) != Some("ed25519") {
        return None;
    }
    match manifest.get("releaseType").and_then(Value::as_str) {
        Some("ordinary") => {}
        Some("removal-bearing") => {
            let bc = manifest.get("breakingChanges")?;
            if !bc.is_object() {
                return None;
            }
            let list_len = |key: &str| -> Option<usize> {
                let list = bc.get(key)?.as_array()?;
                if list.iter().all(|v| v.as_str().map_or(false, |s| !s.is_empty())) {
                    Some(list.len())
                } else {
                    None
                }
            };
            let total = list_len("removedDevices")?
                + list_len("removedBrowserVersions")?
                + list_len("removedTemplates")?;
            if total == 0 {
                return None;
            }
        }
        _ => return None,
    }
    Some(manifest)
}

const DOMAIN_SEPARATOR: &str = "nexora-catalog-manifest-v1";

/* ---------------- manifest table (parseManifestTable mirror) --- */

struct ArtifactEntry {
    file: String,
    data_version: String,
    schema_version: i64,
    sha256: String,
    size_bytes: u64,
    dataset_checksum: Option<String>,
}

struct ManifestTable {
    release_id: String,
    release_sequence: i64,
    desktop: ArtifactEntry,
    devices: ArtifactEntry,
    ua_templates: ArtifactEntry,
    ua_catalog: Option<ArtifactEntry>,
    grouped_index: Option<ArtifactEntry>,
}

/// The artifact role registry (catalogLoader.ts mirror): the file
/// each role must name and the schema versions this build accepts.
fn role_spec(key: &str) -> Option<(&'static str, &'static [i64])> {
    match key {
        "desktop" => Some(("desktop-catalog.json", &[1])),
        "devices" => Some(("devices.json", &[2])),
        "uaTemplates" => Some(("ua_templates.json", &[1])),
        "uaCatalog" => Some(("unified-catalog.json", &[1])),
        "groupedIndex" => Some(("devices.standard.json", &[1])),
        _ => None,
    }
}

fn parse_artifact_entry(key: &str, raw: &Value) -> Option<ArtifactEntry> {
    let (file, schema_versions) = role_spec(key)?;
    if !raw.is_object() {
        return None;
    }
    if raw.get("file").and_then(Value::as_str) != Some(file) {
        return None;
    }
    let data_version = raw
        .get("dataVersion")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_string();
    let schema_version = raw.get("schemaVersion").and_then(Value::as_i64)?;
    if !schema_versions.contains(&schema_version) {
        return None;
    }
    let sha256 = raw.get("sha256").and_then(Value::as_str)?;
    if !is_hex64(sha256) {
        return None;
    }
    let size_bytes = raw.get("sizeBytes").and_then(Value::as_u64)?;
    if size_bytes == 0 {
        return None;
    }
    let dataset_checksum = if key == "uaCatalog" {
        let cs = raw.get("datasetChecksum").and_then(Value::as_str)?;
        if !is_hex64(cs) {
            return None;
        }
        Some(cs.to_string())
    } else {
        None
    };
    Some(ArtifactEntry {
        file: file.to_string(),
        data_version,
        schema_version,
        sha256: sha256.to_string(),
        size_bytes,
        dataset_checksum,
    })
}

fn parse_manifest_table(raw: &Value) -> Option<ManifestTable> {
    if !raw.is_object() {
        return None;
    }
    if raw.get("schemaVersion").and_then(Value::as_i64) != Some(1) {
        return None;
    }
    let release_id = raw
        .get("catalogReleaseId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_string();
    let release_sequence = raw.get("releaseSequence").and_then(Value::as_i64)?;
    let signing = raw.get("signing")?;
    if !signing.is_object() || signing.get("status").and_then(Value::as_str).is_none() {
        return None;
    }
    let artifacts = raw.get("artifacts")?;
    if !artifacts.is_object() {
        return None;
    }
    Some(ManifestTable {
        release_id,
        release_sequence,
        desktop: parse_artifact_entry("desktop", artifacts.get("desktop")?)?,
        devices: parse_artifact_entry("devices", artifacts.get("devices")?)?,
        ua_templates: parse_artifact_entry("uaTemplates", artifacts.get("uaTemplates")?)?,
        ua_catalog: match artifacts.get("uaCatalog") {
            None => None,
            Some(entry) => Some(parse_artifact_entry("uaCatalog", entry)?),
        },
        grouped_index: match artifacts.get("groupedIndex") {
            None => None,
            Some(entry) => Some(parse_artifact_entry("groupedIndex", entry)?),
        },
    })
}

/* ---------------- snapshot loading ----------------------------- */

fn declared_release_id<'a>(key: &str, value: &'a Value) -> Option<&'a str> {
    if key == "devices" {
        value.get("meta")?.get("catalogReleaseId")?.as_str()
    } else {
        value.get("catalogReleaseId")?.as_str()
    }
}

fn declared_data_version<'a>(key: &str, value: &'a Value) -> Option<&'a str> {
    if key == "devices" {
        value.get("meta")?.get("dataVersion")?.as_str()
    } else {
        value.get("dataVersion")?.as_str()
    }
}

fn declared_schema_version(key: &str, value: &Value) -> Option<i64> {
    match key {
        "devices" => value.get("meta")?.get("schemaVersion")?.as_i64(),
        "uaTemplates" => value.get("uaTemplatesSchema")?.as_i64(),
        _ => value.get("schemaVersion")?.as_i64(),
    }
}

/// The unified dataset's own validation (validateUnifiedCatalog
/// mirror): envelope shape, release identity, schema agreement,
/// and the internal checksum — the manifest entry's, the dataset's
/// recorded one, and the recomputed one must all three agree.
fn validate_unified_dataset(table: &ManifestTable, entry: &ArtifactEntry, root: &Value) -> bool {
    let dataset = match root.get("dataset") {
        Some(d) if d.is_object() => d,
        _ => return false,
    };
    if !root.get("sections").map_or(false, Value::is_object) {
        return false;
    }
    if dataset.get("catalog_version").and_then(Value::as_str) != Some(table.release_id.as_str()) {
        return false;
    }
    if dataset.get("schema_version").and_then(Value::as_i64) != Some(entry.schema_version) {
        return false;
    }
    let is_count = |v: Option<&Value>| v.map_or(false, |n| n.as_u64().is_some());
    if dataset
        .get("generated_from")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .is_none()
        || !is_count(dataset.get("verified_template_count"))
        || !is_count(dataset.get("candidate_count"))
        || !is_count(dataset.get("deferred_template_count"))
        || !is_count(dataset.get("total_known_combinations"))
    {
        return false;
    }
    let checksum = match dataset.get("checksum") {
        Some(c) if c.is_object() => c,
        _ => return false,
    };
    if checksum.get("algorithm").and_then(Value::as_str) != Some("SHA-256") {
        return false;
    }
    let checksum_value = match checksum.get("value").and_then(Value::as_str) {
        Some(v) if is_hex64(v) => v,
        _ => return false,
    };
    if entry.dataset_checksum.as_deref() != Some(checksum_value) {
        return false;
    }
    let covered = serde_json::json!({
        "catalog_version": dataset.get("catalog_version"),
        "schema_version": dataset.get("schema_version"),
        "generated_from": dataset.get("generated_from"),
        "verified_template_count": dataset.get("verified_template_count"),
        "candidate_count": dataset.get("candidate_count"),
        "deferred_template_count": dataset.get("deferred_template_count"),
        "total_known_combinations": dataset.get("total_known_combinations"),
        "sections": root.get("sections"),
    });
    let canonical = match canonical_json(&covered) {
        Some(c) => c,
        None => return false,
    };
    sha256_hex(canonical.as_bytes()) == checksum_value
}

/// Streamed SHA-256 + size of a stored file (the grouped index is
/// never loaded into memory).
fn hash_file(path: &std::path::Path) -> Option<(u64, String)> {
    use std::io::Read as _;
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let n = file.read(&mut buffer).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
        total += n as u64;
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    Some((total, out))
}

/// Load and fully verify one stored snapshot, through the store's
/// own read surface. None on any deviation — fail closed.
fn load_verified_snapshot(
    release_id: &str,
    expected_sequence: Option<i64>,
    slots: &[KeySlot],
) -> Option<CatalogData> {
    let manifest_bytes = catalog_store::boundary_read_snapshot_file(release_id, MANIFEST_FILE).ok()?;
    let sig_bytes = catalog_store::boundary_read_snapshot_file(release_id, SIGNATURE_FILE).ok()?;
    let manifest = verify_signed_manifest(&manifest_bytes, &sig_bytes, slots)?;
    if manifest.get("catalogReleaseId").and_then(Value::as_str) != Some(release_id) {
        return None;
    }
    let table = parse_manifest_table(&manifest)?;
    if table.release_id != release_id {
        return None;
    }
    if let Some(expected) = expected_sequence {
        if table.release_sequence != expected {
            return None;
        }
    }
    // Every listed artifact: exact size + SHA-256 against the
    // signed manifest, then cross-file agreement.
    let mut load_artifact = |key: &str, entry: &ArtifactEntry| -> Option<Value> {
        let bytes = catalog_store::boundary_read_snapshot_file(release_id, &entry.file).ok()?;
        if bytes.len() as u64 != entry.size_bytes {
            return None;
        }
        if sha256_hex(&bytes) != entry.sha256 {
            return None;
        }
        let value: Value = serde_json::from_slice(&bytes).ok()?;
        if declared_release_id(key, &value) != Some(table.release_id.as_str()) {
            return None;
        }
        if declared_data_version(key, &value) != Some(entry.data_version.as_str()) {
            return None;
        }
        if declared_schema_version(key, &value) != Some(entry.schema_version) {
            return None;
        }
        Some(value)
    };
    let desktop = load_artifact("desktop", &table.desktop)?;
    let devices = load_artifact("devices", &table.devices)?;
    let ua_templates = load_artifact("uaTemplates", &table.ua_templates)?;
    let unified = match &table.ua_catalog {
        None => None,
        Some(entry) => {
            let bytes = catalog_store::boundary_read_snapshot_file(release_id, &entry.file).ok()?;
            if bytes.len() as u64 != entry.size_bytes {
                return None;
            }
            if sha256_hex(&bytes) != entry.sha256 {
                return None;
            }
            let value: Value = serde_json::from_slice(&bytes).ok()?;
            if !value.is_object() || !validate_unified_dataset(&table, entry, &value) {
                return None;
            }
            Some(value)
        }
    };
    if let Some(entry) = &table.grouped_index {
        let path = catalog_store::boundary_snapshot_file_path(release_id, &entry.file).ok()?;
        let (size, hash) = hash_file(&path)?;
        if size != entry.size_bytes || hash != entry.sha256 {
            return None;
        }
    }
    Some(CatalogData {
        release_id: table.release_id,
        desktop,
        devices,
        ua_templates,
        unified,
    })
}

/* ---------------- pointer resolution ------------------------- */

enum ParsedPointer {
    Bundled,
    Remote { active_release_id: String, release_sequence: i64 },
}

/// The on-disk pointer shapes (parsePointer mirror).
fn parse_pointer(bytes: &[u8]) -> Option<ParsedPointer> {
    let text = std::str::from_utf8(bytes).ok()?;
    let value: Value = serde_json::from_str(text).ok()?;
    if !value.is_object() {
        return None;
    }
    if value.get("source").and_then(Value::as_str) == Some("bundled")
        && value.as_object().map_or(false, |o| o.len() == 1)
    {
        return Some(ParsedPointer::Bundled);
    }
    let active = value.get("activeReleaseId").and_then(Value::as_str)?;
    if !catalog_store::valid_release_id(active) {
        return None;
    }
    let sequence = value.get("releaseSequence").and_then(Value::as_i64)?;
    if sequence < 0 {
        return None;
    }
    match value.get("previousReleaseId") {
        None | Some(Value::Null) => {}
        Some(Value::String(id)) if catalog_store::valid_release_id(id) => {}
        _ => return None,
    }
    Some(ParsedPointer::Remote {
        active_release_id: active.to_string(),
        release_sequence: sequence,
    })
}

/// The verified derivation data for the snapshot a selection
/// names, when the store's current or rollback pointer targets
/// that release and the snapshot fully re-verifies. None when the
/// release is not a live snapshot target or anything fails to
/// verify — the caller fails the write closed.
pub fn verified_snapshot_data(release_id: &str) -> Option<CatalogData> {
    verified_snapshot_data_with_slots(release_id, KEY_SLOTS)
}

fn verified_snapshot_data_with_slots(release_id: &str, slots: &[KeySlot]) -> Option<CatalogData> {
    for which in ["current", "previous"] {
        // An unreadable or unparseable pointer is just another
        // route to the next candidate (resolveCatalog's contract).
        let raw = match catalog_store::boundary_read_pointer(which) {
            Ok(Some(bytes)) => bytes,
            _ => continue,
        };
        let pointer = match parse_pointer(&raw) {
            Some(p) => p,
            None => continue,
        };
        match pointer {
            // The bundled-state marker is authoritative as the
            // current pointer; as the backup it names no remote
            // snapshot either. Either way it contributes nothing
            // here (mirrors resolveCatalog).
            ParsedPointer::Bundled => {
                if which == "current" {
                    return None;
                }
            }
            ParsedPointer::Remote { active_release_id, release_sequence } => {
                if active_release_id != release_id {
                    continue;
                }
                return load_verified_snapshot(release_id, Some(release_sequence), slots);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const TEST_KEY_ID: &str = "test-key-1";

    fn test_slots(key: &SigningKey) -> Vec<KeySlot> {
        // Leak is fine in tests: the slot table is 'static.
        let b64 = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
        vec![KeySlot {
            key_id: Box::leak(TEST_KEY_ID.to_string().into_boxed_str()),
            public_key_base64: Box::leak(b64.into_boxed_str()),
        }]
    }

    fn signed_manifest(key: &SigningKey, manifest: &Value) -> (Vec<u8>, Vec<u8>) {
        let canonical = canonical_json(manifest).unwrap();
        let mut message = Vec::new();
        message.extend_from_slice(DOMAIN_SEPARATOR.as_bytes());
        message.push(0);
        message.extend_from_slice(canonical.as_bytes());
        let signature = key.sign(&message);
        let envelope = serde_json::json!({
            "key_id": TEST_KEY_ID,
            "algorithm": "ed25519",
            "signature": base64::engine::general_purpose::STANDARD.encode(signature.to_bytes()),
        });
        (
            canonical.into_bytes(),
            serde_json::to_vec(&envelope).unwrap(),
        )
    }

    #[test]
    fn canonical_json_sorts_keys_and_escapes_like_json_stringify() {
        let value = serde_json::json!({"b": 1, "a": {"d": [true, null], "c": "x\ty\u{8}z"}});
        assert_eq!(
            canonical_json(&value).unwrap(),
            "{\"a\":{\"c\":\"x\\ty\\bz\",\"d\":[true,null]},\"b\":1}"
        );
    }

    #[test]
    fn signed_manifest_verifies_and_tampering_fails() {
        let key = SigningKey::from_bytes(&[7u8; 32]);
        let slots = test_slots(&key);
        let manifest = serde_json::json!({
            "catalogReleaseId": "2099.01.01.1",
            "releaseSequence": 7,
            "releaseType": "ordinary",
            "schemaVersion": 1,
            "signing": {"status": "signed", "algorithm": "ed25519", "keyId": TEST_KEY_ID},
            "artifacts": {},
        });
        let (manifest_bytes, envelope_bytes) = signed_manifest(&key, &manifest);
        let verified = verify_signed_manifest(&manifest_bytes, &envelope_bytes, &slots)
            .expect("a correctly signed canonical manifest verifies");
        assert_eq!(verified["catalogReleaseId"], "2099.01.01.1");
        // Tampered content no longer matches its signature.
        let mut tampered = manifest_bytes.clone();
        tampered[20] ^= 1;
        assert!(verify_signed_manifest(&tampered, &envelope_bytes, &slots).is_none());
        // A non-canonical spelling of the same content is refused
        // even with a signature over the canonical form.
        let pretty = serde_json::to_string_pretty(&manifest).unwrap();
        assert!(verify_signed_manifest(pretty.as_bytes(), &envelope_bytes, &slots).is_none());
    }

    /// A fully signed synthetic snapshot staged in a test root's
    /// catalog store with the pointer targeting it — the staging
    /// the boundary tests share, so a test can mutate exactly one
    /// thing (a stored artifact, the pointer) and watch the load
    /// fail closed.
    struct StagedSnapshot {
        _root: crate::store::TestRoot,
        slots: Vec<KeySlot>,
        release: &'static str,
        store_dir: std::path::PathBuf,
        snap_dir: std::path::PathBuf,
    }

    fn stage_signed_snapshot(tag: &str) -> StagedSnapshot {
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let slots = test_slots(&key);
        let release = "2099.01.01.1";
        let data_version = "2099.01.01.1-data";

        // A minimal unified dataset in the published shapes: one
        // Edge template whose recorded pairing is 158.0.0.0/158.0.0.0.
        let seg = |overrides: serde_json::Value| {
            let mut base = serde_json::json!({
                "segment_id": "s00", "kind": "literal", "text": null, "token_name": null,
                "roles": [], "version_source": "none", "version_group_id": null,
                "version_format": null, "frozen_value": null, "platform_token_id": null,
                "joiner": null,
            });
            base.as_object_mut().unwrap().extend(overrides.as_object().unwrap().clone());
            base
        };
        let edge_seq = serde_json::json!([
            seg(serde_json::json!({"segment_id": "s01", "kind": "literal", "text": "Mozilla/5.0 ("})),
            seg(serde_json::json!({"segment_id": "s02", "kind": "platform", "roles": ["platform"], "version_source": "os_version_token", "version_format": "nt-version", "platform_token_id": "pt.windows.win64-x64"})),
            seg(serde_json::json!({"segment_id": "s03", "kind": "literal", "text": ") "})),
            seg(serde_json::json!({"segment_id": "s04", "kind": "token", "token_name": "AppleWebKit", "joiner": "/", "version_source": "frozen_literal", "version_format": "frozen-literal", "frozen_value": "537.36"})),
            seg(serde_json::json!({"segment_id": "s05", "kind": "literal", "text": " (KHTML, like Gecko) "})),
            seg(serde_json::json!({"segment_id": "s06", "kind": "token", "token_name": "Chrome", "joiner": "/", "version_source": "engine_version", "version_format": "reduced-major"})),
            seg(serde_json::json!({"segment_id": "s07", "kind": "literal", "text": " "})),
            seg(serde_json::json!({"segment_id": "s08", "kind": "token", "token_name": "Safari", "joiner": "/", "version_source": "frozen_literal", "version_format": "frozen-literal", "frozen_value": "537.36"})),
            seg(serde_json::json!({"segment_id": "s09", "kind": "literal", "text": " "})),
            seg(serde_json::json!({"segment_id": "s10", "kind": "token", "token_name": "Edg", "joiner": "/", "version_source": "browser_version", "version_format": "full"})),
        ]);
        let sections = serde_json::json!({
            "operating_systems": [{"id": "windows"}],
            "browsers": [{"id": "edge"}],
            "platform_tokens": [
                {"id": "pt.windows.win64-x64", "os_id": "windows",
                 "token_text": "Windows NT {os_version_token}; Win64; x64",
                 "os_version_token_format": "nt-version"},
            ],
            "ua_templates": [{
                "id": "tpl.windows.edge", "os_id": "windows", "browser_id": "edge",
                "variant": null, "scope_status": "active",
                "platform_token_id": "pt.windows.win64-x64", "actual_os_version": "10",
                "ua_os_version_token": "10.0", "engine_family": "blink",
                "token_sequence": edge_seq,
                "fixture": {"ua_string": EDGE_UA, "browser_version": "158.0.0.0",
                            "engine_version": "158.0.0.0", "os_version_token": "10.0"},
                "provenance": {},
            }],
            "version_mappings": [
                {"template_id": "tpl.windows.edge", "coupling": ["independent"], "version_groups": []},
            ],
            "webgl_references": [], "screen_references": [], "hardware_references": [],
            "exclusions": [], "version_sources": [], "candidate_examples": [],
        });
        let covered = serde_json::json!({
            "catalog_version": release, "schema_version": 1, "generated_from": "boundary-test",
            "verified_template_count": 1, "candidate_count": 0, "deferred_template_count": 0,
            "total_known_combinations": 1, "sections": sections,
        });
        let dataset_checksum = sha256_hex(canonical_json(&covered).unwrap().as_bytes());
        let unified = serde_json::json!({
            "dataset": {
                "catalog_version": release, "schema_version": 1, "generated_from": "boundary-test",
                "verified_template_count": 1, "candidate_count": 0, "deferred_template_count": 0,
                "total_known_combinations": 1,
                "checksum": {"algorithm": "SHA-256", "value": dataset_checksum},
            },
            "sections": sections,
        });

        let desktop = serde_json::json!({"catalogReleaseId": release, "dataVersion": data_version, "schemaVersion": 1, "platforms": {}});
        let devices = serde_json::json!({"meta": {"catalogReleaseId": release, "dataVersion": data_version, "schemaVersion": 2}, "android": []});
        let ua_templates = serde_json::json!({"catalogReleaseId": release, "dataVersion": data_version, "uaTemplatesSchema": 1, "records": []});
        let artifact = |value: &serde_json::Value| -> (Vec<u8>, String, usize) {
            let bytes = serde_json::to_vec(value).unwrap();
            (bytes.clone(), sha256_hex(&bytes), bytes.len())
        };
        let (desktop_b, desktop_h, desktop_n) = artifact(&desktop);
        let (devices_b, devices_h, devices_n) = artifact(&devices);
        let (templates_b, templates_h, templates_n) = artifact(&ua_templates);
        let (unified_b, unified_h, unified_n) = artifact(&unified);
        let entry = |file: &str, sha: &str, size: usize, schema: i64| {
            serde_json::json!({"file": file, "dataVersion": data_version, "schemaVersion": schema, "sha256": sha, "sizeBytes": size})
        };
        let mut ua_entry = entry("unified-catalog.json", &unified_h, unified_n, 1);
        ua_entry["datasetChecksum"] = serde_json::Value::String(dataset_checksum.clone());
        let manifest = serde_json::json!({
            "schemaVersion": 1, "catalogReleaseId": release, "releaseSequence": 9,
            "releaseType": "ordinary",
            "signing": {"status": "signed", "algorithm": "ed25519", "keyId": TEST_KEY_ID},
            "artifacts": {
                "desktop": entry("desktop-catalog.json", &desktop_h, desktop_n, 1),
                "devices": entry("devices.json", &devices_h, devices_n, 2),
                "uaTemplates": entry("ua_templates.json", &templates_h, templates_n, 1),
                "uaCatalog": ua_entry,
            },
        });
        let (manifest_b, envelope_b) = signed_manifest(&key, &manifest);

        let root = crate::store::test_root(tag);
        let store_dir = crate::store::config_root().unwrap().join("catalog-store");
        let snap_dir = store_dir.join("snapshots").join(release);
        std::fs::create_dir_all(&snap_dir).unwrap();
        for (name, bytes) in [
            ("catalog-manifest.json", manifest_b),
            ("catalog-manifest.sig", envelope_b),
            ("desktop-catalog.json", desktop_b),
            ("devices.json", devices_b),
            ("ua_templates.json", templates_b),
            ("unified-catalog.json", unified_b),
        ] {
            std::fs::write(snap_dir.join(name), bytes).unwrap();
        }
        std::fs::write(
            store_dir.join("pointer.json"),
            serde_json::to_vec(&serde_json::json!({
                "activeReleaseId": release, "releaseSequence": 9, "previousReleaseId": null,
            }))
            .unwrap(),
        )
        .unwrap();
        StagedSnapshot { _root: root, slots, release, store_dir, snap_dir }
    }

    #[test]
    fn a_signed_stored_snapshot_loads_through_the_pointer_and_drives_the_boundary() {
        use ua_validation::catalog::check_catalog_from;
        let staged = stage_signed_snapshot("catalog-boundary");
        let release = staged.release;
        let data = verified_snapshot_data_with_slots(release, &staged.slots)
            .expect("the signed stored snapshot must load through the pointer");
        assert_eq!(data.release_id, release);
        assert!(data.unified.is_some());
        let cfg = serde_json::json!({
            "schema_version": 1, "mode": "browser", "custom_override": false,
            "selected": {
                "catalog_release_id": release, "platform": "windows", "device_id": null,
                "browser_id": "edge", "browser_version": "158.0.0.0", "template_id": null,
            },
        });
        assert!(check_catalog_from(&data, EDGE_UA, &cfg, Some("158.0.0.0")).is_ok());
        // And a release the pointer does not target is unavailable.
        assert!(verified_snapshot_data_with_slots("2026.12.05.2", &staged.slots).is_none());
    }

    /// Stage 2C evidence (Point B): one flipped byte in a stored
    /// artifact breaks its SHA-256 against the signed manifest, so
    /// the whole snapshot is unavailable to the write boundary —
    /// presence on disk alone is never trusted.
    #[test]
    fn a_snapshot_with_a_tampered_artifact_is_unavailable_to_the_boundary() {
        let staged = stage_signed_snapshot("catalog-boundary-tampered");
        let path = staged.snap_dir.join("unified-catalog.json");
        let mut bytes = std::fs::read(&path).unwrap();
        let mid = bytes.len() / 2;
        bytes[mid] ^= 1;
        std::fs::write(&path, bytes).unwrap();
        assert!(verified_snapshot_data_with_slots(staged.release, &staged.slots).is_none());
    }

    /// Stage 2C evidence (Point B): the signed manifest's sequence
    /// must agree with the pointer that targets the release; a
    /// pointer claiming a different sequence makes the snapshot
    /// unavailable.
    #[test]
    fn a_snapshot_whose_sequence_disagrees_with_the_pointer_is_unavailable() {
        let staged = stage_signed_snapshot("catalog-boundary-sequence");
        std::fs::write(
            staged.store_dir.join("pointer.json"),
            serde_json::to_vec(&serde_json::json!({
                "activeReleaseId": staged.release, "releaseSequence": 10, "previousReleaseId": null,
            }))
            .unwrap(),
        )
        .unwrap();
        assert!(verified_snapshot_data_with_slots(staged.release, &staged.slots).is_none());
    }

    const EDGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0";

    #[test]
    fn the_published_sequence6_manifest_verifies_against_the_compiled_slot() {
        let manifest_bytes = include_bytes!("../tests/fixtures/catalog-seq6/catalog-manifest.json");
        let envelope_bytes = include_bytes!("../tests/fixtures/catalog-seq6/catalog-manifest.sig");
        let verified = verify_signed_manifest(manifest_bytes, envelope_bytes, KEY_SLOTS)
            .expect("the published sequence-6 manifest must verify against slot 1");
        assert_eq!(verified["catalogReleaseId"], "2026.12.05.2");
        assert_eq!(verified["releaseSequence"], 6);
        let table = parse_manifest_table(&verified).expect("the manifest table parses");
        assert_eq!(table.release_id, "2026.12.05.2");
        assert!(table.ua_catalog.is_some());
        assert!(table.grouped_index.is_some());
    }
}
