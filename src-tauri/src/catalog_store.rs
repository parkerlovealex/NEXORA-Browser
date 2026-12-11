//! `catalog_store`: durable storage for remotely delivered catalog
//! snapshots (Phase 5.4.8.3). A dedicated, narrow command surface —
//! NOT a generic filesystem API:
//!
//!   * Callers never supply paths. Every path is built here from the
//!     app's config root plus a release ID validated in Rust
//!     (`NNNN.NN.NN.N`, digits and dots only) and one of the fixed
//!     catalog file names, so traversal is impossible by construction.
//!   * All operations stay inside `<config root>/catalog-store/`.
//!   * Symbolic links and unexpected filesystem objects are rejected
//!     wherever the store reads, writes or promotes.
//!   * A verified snapshot directory is never overwritten.
//!   * Downloads validate every redirect hop against the catalog
//!     asset URL policy before following it (the webview's fetch
//!     cannot enforce per-hop policy, so the transport lives here).
//!   * The pointer swap preserves the last-known-good pointer and
//!     orders its writes temp-file → sync → rename → directory sync,
//!     so a crash leaves either the old or the new pointer, never a
//!     torn one, and recovery information is never destroyed.
//!
//! The profile write boundary (`crate::ua_check` in profile saves) is
//! a separate authority and is not touched by this module.

use std::collections::HashSet;
use std::fs;
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};

/// Process-wide serialization for the pointer commit (Phase 5.4.8.3,
/// final correction): the optimistic hash check alone cannot stop
/// two SIMULTANEOUS commits from both passing the comparison before
/// either writes. The commit's whole critical section — read current
/// → compare hash → preserve backup → replace pointer → sync — runs
/// under this lock, which makes the store's single-writer property
/// enforceable rather than an assumption about callers.
static POINTER_COMMIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

const FILE_NAMES: [&str; 7] = [
    "catalog-manifest.json",
    "catalog-manifest.sig",
    "desktop-catalog.json",
    "devices.json",
    "ua_templates.json",
    // The unified catalog dataset (unified-catalog discovery update):
    // a unified release's sixth file, stored in the same per-release
    // snapshot directory as the legacy five, so a sequence's artifact
    // set is promoted, activated and rolled back as one unit.
    "unified-catalog.json",
    // The Tier-2 grouped device index (v2.3.0 Stage 1): streamed and
    // validated natively (see catalog_store_download_streamed and
    // catalog_store_validate_grouped); its bytes never cross IPC.
    "devices.standard.json",
];
/// The exact hosts a catalog download may touch: the API's github.com
/// URLs redirect to release-assets.githubusercontent.com (verified
/// against a real NEXORA-Browser v2.1.8 release asset, 2026-12-02);
/// objects.githubusercontent.com is the legacy asset host. Exact
/// matches only — never a wildcard.
const ASSET_HOSTS: [&str; 3] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const MAX_POINTER_BYTES: usize = 16 * 1024;
const MAX_REDIRECT_HOPS: usize = 5;
/// Catalog discovery (Phase 5.4.8.6 fix): the releases-latest
/// endpoint of the catalog repository. Fixed here — the command
/// takes no URL, headers or any other caller input, so discovery
/// can only ever ask this one HTTPS question. The native transport
/// replaces the webview fetch, which the production CSP
/// (`connect-src 'self' ipc: http://ipc.localhost`) blocks from
/// reaching api.github.com at all.
const DISCOVERY_ENDPOINT: &str =
    "https://api.github.com/repos/parkerlovealex/NEXORA/releases/latest";
/// The catalog discovery pointer (v2.3.0 Stage 1): a small static
/// file on owner-controlled GitHub static hosting — a CDN, not the
/// quota-limited API. Two fixed locations, primary and mirror; the
/// command takes only the source name, never a URL. The pointer is
/// discovery metadata only — the TypeScript pipeline validates it
/// strictly and the signed manifest remains the sole trust root.
const POINTER_PAGES_URL: &str =
    "https://parkerlovealex.github.io/NEXORA/catalog-latest.json";
const POINTER_RAW_URL: &str =
    "https://raw.githubusercontent.com/parkerlovealex/NEXORA/catalog-pointer/catalog-latest.json";
/// The pointer byte cap, matching catalogPointer.ts
/// MAX_POINTER_BYTES: the body is counted as it arrives and the
/// request aborted the moment it exceeds this.
const MAX_POINTER_FETCH_BYTES: u64 = 16 * 1024;
/// The bounded archival release list (v2.3.0 Stage 1): at most one
/// fetch per check, used only when the pointer's history cannot
/// establish the catch-up chain (e.g. a client older than the
/// history window). One page of 100 releases is the whole bound.
const RELEASE_LIST_ENDPOINT: &str =
    "https://api.github.com/repos/parkerlovealex/NEXORA/releases?per_page=100";
const MAX_RELEASE_LIST_BYTES: u64 = 1024 * 1024;
/// The discovery metadata cap, matching the TypeScript pipeline's
/// MAX_METADATA_BYTES: the body is counted as it arrives and the
/// request aborted the moment it exceeds this.
const MAX_DISCOVERY_BYTES: u64 = 256 * 1024;
const DISCOVERY_USER_AGENT: &str = "NEXORA-Browser";

fn err<T>(msg: impl Into<String>) -> Result<T, String> {
    Err(msg.into())
}

/// Release IDs are `NNNN.NN.NN.N` (the catalog release ID format):
/// four dot-separated numeric parts, year exactly four digits, month
/// and day exactly two, sequence one or more. Anything else — path
/// separators, dots-only tricks, empty parts — is rejected.
pub fn valid_release_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let lens = [4, 2, 2, 0];
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if lens[i] > 0 && part.len() != lens[i] {
            return false;
        }
    }
    true
}

fn valid_file_name(name: &str) -> bool {
    FILE_NAMES.contains(&name)
}

/// The catalog asset URL policy, enforced on the initial URL and on
/// every redirect hop: HTTPS only, an exact host allowlist, no
/// userinfo, and no explicit port. The port rule inspects the raw
/// authority because URL parsers normalize the default port away —
/// an explicitly written ":443" must still be rejected (the same
/// rule the TypeScript validator applies in catalogDiscovery.ts).
pub fn validate_asset_url(raw: &str) -> Result<url::Url, String> {
    let scheme_end = raw.find("://").ok_or("asset URL has no scheme")?;
    let after_scheme = &raw[scheme_end + 3..];
    let authority_end = after_scheme
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.contains(':') || authority.contains('@') {
        return err("asset URL authority must not carry a port or userinfo");
    }
    let parsed = url::Url::parse(raw).map_err(|_| "asset URL is not parseable".to_string())?;
    if parsed.scheme() != "https" {
        return err("asset URL must be https");
    }
    match parsed.host_str() {
        Some(host) if ASSET_HOSTS.contains(&host) => {}
        _ => return err("asset URL host is not allowlisted"),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return err("asset URL must not carry userinfo");
    }
    if parsed.port().is_some() {
        return err("asset URL must not carry an explicit port");
    }
    Ok(parsed)
}

fn store_root() -> Result<PathBuf, String> {
    Ok(crate::store::config_root()
        .map_err(|e| e.to_string())?
        .join("catalog-store"))
}

/// Reject when `path` exists as a symbolic link; missing is fine.
fn reject_symlink(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(md) if md.file_type().is_symlink() => {
            err(format!("catalog store: {} is a symbolic link", path.display()))
        }
        _ => Ok(()),
    }
}

/// Create (when missing) and validate the store's directory skeleton.
fn ensure_root(root: &Path) -> Result<(), String> {
    for dir in [root.to_path_buf(), root.join("staging"), root.join("snapshots")] {
        reject_symlink(&dir)?;
        fs::create_dir_all(&dir).map_err(|e| format!("catalog store: cannot create {}: {e}", dir.display()))?;
        reject_symlink(&dir)?;
        if !dir.is_dir() {
            return err(format!("catalog store: {} is not a directory", dir.display()));
        }
    }
    Ok(())
}

fn sync_dir(path: &Path) {
    #[cfg(unix)]
    {
        if let Ok(f) = fs::File::open(path) {
            let _ = f.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn write_file_sync(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut f = fs::File::create(path)
        .map_err(|e| format!("catalog store: cannot create {}: {e}", path.display()))?;
    f.write_all(bytes)
        .map_err(|e| format!("catalog store: cannot write {}: {e}", path.display()))?;
    f.sync_all()
        .map_err(|e| format!("catalog store: cannot sync {}: {e}", path.display()))?;
    Ok(())
}

fn area_dir(root: &Path, area: &str, id: &str) -> Result<PathBuf, String> {
    if area != "staging" && area != "snapshots" {
        return err("catalog store: unknown area");
    }
    if !valid_release_id(id) {
        return err("catalog store: invalid release id");
    }
    Ok(root.join(area).join(id))
}

/// Download one asset into staging, following redirects manually so
/// every hop is validated before it is followed. The body is counted
/// as it arrives and aborted the moment it exceeds `max_bytes`.
async fn download_with_policy(
    root: &Path,
    id: &str,
    name: &str,
    start: &str,
    max_bytes: u64,
    validate: &(dyn Fn(&str) -> Result<url::Url, String> + Send + Sync),
) -> Result<u64, String> {
    if !valid_file_name(name) {
        return err("catalog store: unknown file name");
    }
    let dir = area_dir(root, "staging", id)?;
    reject_symlink(&root.join("staging"))?;
    reject_symlink(&dir)?;
    fs::create_dir_all(&dir).map_err(|e| format!("catalog store: cannot create staging: {e}"))?;
    reject_symlink(&dir)?;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("catalog store: cannot build download client: {e}"))?;

    let mut current = validate(start)?;
    let mut response = None;
    for _ in 0..=MAX_REDIRECT_HOPS {
        let resp = client
            .get(current.clone())
            .send()
            .await
            .map_err(|e| format!("catalog store: download failed: {e}"))?;
        let status = resp.status();
        if status.is_success() {
            response = Some(resp);
            break;
        }
        if status.is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("catalog store: redirect without a Location header")?;
            let next = current
                .join(location)
                .map_err(|_| "catalog store: redirect Location is not a valid URL".to_string())?;
            current = validate(next.as_str())?;
            continue;
        }
        return err(format!("catalog store: download returned HTTP {status}"));
    }
    let mut resp = response.ok_or("catalog store: too many redirects")?;

    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("catalog store: download read failed: {e}"))?
    {
        if buf.len() as u64 + chunk.len() as u64 > max_bytes {
            return err("catalog store: downloaded asset exceeds its size cap");
        }
        buf.extend_from_slice(&chunk);
    }

    let target = dir.join(name);
    reject_symlink(&target)?;
    write_file_sync(&target, &buf)?;
    Ok(buf.len() as u64)
}

async fn download_command(
    root: &Path,
    id: &str,
    name: &str,
    url: &str,
    max_bytes: u64,
) -> Result<u64, String> {
    ensure_root(root)?;
    download_with_policy(root, id, name, url, max_bytes, &validate_asset_url).await
}

/* ------------------------------------------------------------------ */
/* Tier-2 grouped index (v2.3.0 Stage 1): native streaming download   */
/* and complete structural validation. The index is ~69 MB: it is     */
/* never buffered whole, never crosses IPC, and is trusted only      */
/* after a full streaming pass has verified its SHA-256 against the  */
/* signed manifest and validated the structure of the WHOLE          */
/* document — prefix-only validation is not sufficient.               */
/* ------------------------------------------------------------------ */

const GROUPED_INDEX_FILE: &str = "devices.standard.json";
const GROUPED_INDEX_PART: &str = "devices.standard.json.part";
/// The role registry cap for the grouped index (mirrors
/// CATALOG_ARTIFACT_ROLES.groupedIndex in the TypeScript loader).
const GROUPED_INDEX_MAX_BYTES: u64 = 256 * 1024 * 1024;
const GROUPED_INDEX_ARTIFACT: &str = "nexora-standard-device-database";
const GROUPED_INDEX_TIER: &str = "grouped-index";

/// Stream the grouped index into staging: disk-space precheck over
/// the COMPLETE staging operation, a .part temp file, the registry
/// cap enforced as bytes arrive, sync, then atomic promotion to the
/// final name. Any failure removes the partial file; an existing
/// final file is never overwritten by a re-download, and the active
/// or rollback snapshots are never touched to make room.
async fn download_grouped_impl(
    root: &Path,
    id: &str,
    url: &str,
    total_staging_bytes: u64,
) -> Result<u64, String> {
    ensure_root(root)?;
    let dir = area_dir(root, "staging", id)?;
    reject_symlink(&root.join("staging"))?;
    reject_symlink(&dir)?;
    fs::create_dir_all(&dir).map_err(|e| format!("catalog store: cannot create staging: {e}"))?;
    reject_symlink(&dir)?;

    let free = fs2::free_space(root)
        .map_err(|e| format!("catalog store: cannot read free disk space: {e}"))?;
    if free < total_staging_bytes {
        return err("catalog store: not enough free disk space for the catalog update");
    }

    let target = dir.join(GROUPED_INDEX_FILE);
    reject_symlink(&target)?;
    if target.exists() {
        return err("catalog store: the grouped index is already staged for this release");
    }
    let part = dir.join(GROUPED_INDEX_PART);
    reject_symlink(&part)?;
    // A stale partial from an interrupted attempt is never trusted.
    let _ = fs::remove_file(&part);

    match stream_grouped_to_part(&part, url).await {
        Ok(count) => {
            fs::rename(&part, &target)
                .map_err(|e| format!("catalog store: cannot finalize the grouped index: {e}"))?;
            sync_dir(&dir);
            Ok(count)
        }
        Err(e) => {
            let _ = fs::remove_file(&part);
            Err(e)
        }
    }
}

async fn stream_grouped_to_part(part: &Path, start: &str) -> Result<u64, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|e| format!("catalog store: cannot build download client: {e}"))?;
    let mut current = validate_asset_url(start)?;
    let mut response = None;
    for _ in 0..=MAX_REDIRECT_HOPS {
        let resp = client
            .get(current.clone())
            .send()
            .await
            .map_err(|e| format!("catalog store: download failed: {e}"))?;
        let status = resp.status();
        if status.is_success() {
            response = Some(resp);
            break;
        }
        if status.is_redirection() {
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("catalog store: redirect without a Location header")?;
            let next = current
                .join(location)
                .map_err(|_| "catalog store: redirect Location is not a valid URL".to_string())?;
            current = validate_asset_url(next.as_str())?;
            continue;
        }
        return err(format!("catalog store: download returned HTTP {status}"));
    }
    let mut resp = response.ok_or("catalog store: too many redirects")?;
    if let Some(len) = resp.content_length() {
        if len > GROUPED_INDEX_MAX_BYTES {
            return err("catalog store: downloaded asset exceeds its size cap");
        }
    }
    let mut file = fs::File::create(part)
        .map_err(|e| format!("catalog store: cannot create {}: {e}", part.display()))?;
    let mut count: u64 = 0;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("catalog store: download read failed: {e}"))?
    {
        count += chunk.len() as u64;
        if count > GROUPED_INDEX_MAX_BYTES {
            return err("catalog store: downloaded asset exceeds its size cap");
        }
        file.write_all(&chunk)
            .map_err(|e| format!("catalog store: cannot write {}: {e}", part.display()))?;
    }
    file.sync_all()
        .map_err(|e| format!("catalog store: cannot sync {}: {e}", part.display()))?;
    Ok(count)
}

/// The native grouped-index attestation: measured size and SHA-256
/// plus the device count from the full structural validation.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogGroupedValidation {
    pub size_bytes: u64,
    pub sha256: String,
    pub device_count: u64,
}

/// A reader that hashes and counts everything pulled through it, so
/// one streaming pass yields the document's SHA-256 without ever
/// holding it in memory.
struct HashingReader<R: Read> {
    inner: R,
    hasher: Sha256,
    count: u64,
}

impl<R: Read> Read for HashingReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.hasher.update(&buf[..n]);
            self.count += n as u64;
        }
        Ok(n)
    }
}

/// Validate a stored grouped index against the signed manifest's
/// expectations. Returns Ok(None) for ANY deviation — missing file,
/// size or hash mismatch, malformed or truncated JSON, a structural
/// rule broken anywhere in the document: the caller treats None as
/// "not a valid grouped index" and fails closed. Structural
/// validation covers the whole document: the meta block's identity,
/// schema version and declared device count, and every record's
/// exact field set, field types, tier and slug uniqueness, with the
/// declared count required to equal the actual record count.
fn validate_grouped_impl(
    root: &Path,
    area: &str,
    id: &str,
    expected_size: u64,
    expected_sha256: &str,
    expected_schema_version: u64,
) -> Result<Option<CatalogGroupedValidation>, String> {
    ensure_root(root)?;
    let dir = area_dir(root, area, id)?;
    reject_symlink(&root.join(area))?;
    reject_symlink(&dir)?;
    let path = dir.join(GROUPED_INDEX_FILE);
    reject_symlink(&path)?;
    let md = match fs::metadata(&path) {
        Ok(m) if m.is_file() => m,
        _ => return Ok(None),
    };
    if md.len() != expected_size {
        return Ok(None);
    }
    let file = fs::File::open(&path)
        .map_err(|e| format!("catalog store: cannot open {}: {e}", path.display()))?;
    let mut reader = HashingReader {
        inner: BufReader::with_capacity(64 * 1024, file),
        hasher: Sha256::new(),
        count: 0,
    };
    let structure = grouped_structure(&mut reader, expected_schema_version);
    // Drain whatever the parser did not pull (trailing bytes), so
    // the hash always covers the complete file before comparison.
    let drained = std::io::copy(&mut reader, &mut std::io::sink());
    let device_count = match (structure, drained) {
        (Ok(count), Ok(_)) => count,
        _ => return Ok(None),
    };
    if reader.count != expected_size {
        return Ok(None);
    }
    let digest: String = reader
        .hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if digest != expected_sha256 {
        return Ok(None);
    }
    Ok(Some(CatalogGroupedValidation {
        size_bytes: reader.count,
        sha256: digest,
        device_count,
    }))
}

/// Stream the document structure through a serde visitor: the root
/// object must carry exactly `meta` and `devices`; records are
/// consumed one at a time, so memory stays bounded by one record.
fn grouped_structure<R: Read>(reader: &mut R, expected_schema_version: u64) -> Result<u64, ()> {
    use serde::Deserializer as _;
    let mut de = serde_json::Deserializer::from_reader(reader);
    let count = de
        .deserialize_map(GroupedDocVisitor { expected_schema_version })
        .map_err(|_| ())?;
    de.end().map_err(|_| ())?;
    Ok(count)
}

struct GroupedDocVisitor {
    expected_schema_version: u64,
}

impl<'de> serde::de::Visitor<'de> for GroupedDocVisitor {
    type Value = u64;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "the grouped device index document")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<u64, A::Error> {
        let mut meta_seen = false;
        let mut declared_total: Option<u64> = None;
        let mut devices_seen = false;
        let mut count: u64 = 0;
        let mut slugs: HashSet<String> = HashSet::new();
        while let Some(key) = map.next_key::<String>()? {
            match key.as_str() {
                "meta" => {
                    if meta_seen {
                        return Err(serde::de::Error::custom("duplicate meta block"));
                    }
                    meta_seen = true;
                    let meta = map.next_value::<serde_json::Value>()?;
                    declared_total = Some(
                        check_grouped_meta(&meta, self.expected_schema_version)
                            .ok_or_else(|| serde::de::Error::custom("invalid grouped meta block"))?,
                    );
                }
                "devices" => {
                    if devices_seen {
                        return Err(serde::de::Error::custom("duplicate devices array"));
                    }
                    devices_seen = true;
                    count = map.next_value_seed(GroupedDevicesSeed { slugs: &mut slugs })?;
                }
                _ => return Err(serde::de::Error::custom("unexpected grouped document key")),
            }
        }
        if !meta_seen || !devices_seen {
            return Err(serde::de::Error::custom("grouped document is incomplete"));
        }
        let declared = declared_total.unwrap_or(0);
        if declared == 0 || declared != count {
            return Err(serde::de::Error::custom(
                "grouped device count does not match the declared total",
            ));
        }
        Ok(count)
    }
}

struct GroupedDevicesSeed<'a> {
    slugs: &'a mut HashSet<String>,
}

impl<'de> serde::de::DeserializeSeed<'de> for GroupedDevicesSeed<'_> {
    type Value = u64;

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<u64, D::Error> {
        deserializer.deserialize_seq(GroupedDevicesVisitor { slugs: self.slugs })
    }
}

struct GroupedDevicesVisitor<'a> {
    slugs: &'a mut HashSet<String>,
}

impl<'de> serde::de::Visitor<'de> for GroupedDevicesVisitor<'_> {
    type Value = u64;

    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        write!(f, "the grouped device record array")
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(mut self, mut seq: A) -> Result<u64, A::Error> {
        let mut count: u64 = 0;
        while let Some(record) = seq.next_element::<serde_json::Value>()? {
            let slug = check_grouped_record(&record)
                .ok_or_else(|| serde::de::Error::custom("invalid grouped device record"))?;
            if !self.slugs.insert(slug) {
                return Err(serde::de::Error::custom("duplicate grouped device slug"));
            }
            count += 1;
        }
        Ok(count)
    }
}

/// The meta block's binding invariants: the artifact identity, the
/// schema version the manifest declared, and a positive declared
/// device total. Other meta keys are publisher metadata and are
/// not the validator's business.
fn check_grouped_meta(meta: &serde_json::Value, expected_schema_version: u64) -> Option<u64> {
    let obj = meta.as_object()?;
    if obj.get("artifact")?.as_str()? != GROUPED_INDEX_ARTIFACT {
        return None;
    }
    if obj.get("version")?.as_u64()? != expected_schema_version {
        return None;
    }
    let total = obj.get("total_devices")?.as_u64()?;
    if total == 0 {
        return None;
    }
    Some(total)
}

/// A provenance URL as the dataset's sources carry it: an
/// http(s) string with a non-empty host and no whitespace.
fn valid_provenance_url(value: &serde_json::Value) -> bool {
    let Some(s) = value.as_str() else {
        return false;
    };
    if s.is_empty() || s.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let rest = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"));
    let Some(rest) = rest else {
        return false;
    };
    let host_len = rest
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(rest.len());
    host_len > 0
}

/// A valid ISO calendar date (YYYY-MM-DD) with real month/day
/// ranges, leap years included.
fn valid_release_date(value: &serde_json::Value) -> bool {
    if value.is_null() {
        return true;
    }
    let Some(s) = value.as_str() else {
        return false;
    };
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let num = |lo: usize, hi: usize| -> Option<u32> {
        let mut n: u32 = 0;
        for &c in &b[lo..hi] {
            if !c.is_ascii_digit() {
                return None;
            }
            n = n * 10 + u32::from(c - b'0');
        }
        Some(n)
    };
    let (Some(year), Some(month), Some(day)) = (num(0, 4), num(5, 7), num(8, 10)) else {
        return false;
    };
    if !(1..=12).contains(&month) {
        return false;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let days = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=days).contains(&day)
}

/// One device record's binding invariants, exactly as the real
/// document uses them: the nine fields, their types, the tier, and
/// a non-empty unique slug (returned for the uniqueness check).
/// The inner shapes of `os`, `sources` and `release_date` follow
/// the dataset's own schema (database/SCHEMA.md): `os` carries
/// {family, version, codename, go_edition, raw} with `family` from
/// the schema's controlled vocabulary; `sources` entries are
/// provenance objects {name, url, urls} (never plain strings) and
/// at least one entry per record must carry a provenance URL — a
/// name-only entry (e.g. a LineageOS lineage note) is valid only
/// alongside one; `release_date` is an ISO calendar date or null.
fn check_grouped_record(record: &serde_json::Value) -> Option<String> {
    let obj = record.as_object()?;
    const KEYS: [&str; 9] = [
        "brand",
        "brand_display",
        "hardware",
        "name",
        "os",
        "release_date",
        "slug",
        "sources",
        "tier",
    ];
    if obj.len() != KEYS.len() || !KEYS.iter().all(|k| obj.contains_key(*k)) {
        return None;
    }
    let non_empty = |k: &str| -> Option<()> {
        let s = obj.get(k)?.as_str()?;
        if s.is_empty() {
            return None;
        }
        Some(())
    };
    non_empty("brand")?;
    non_empty("brand_display")?;
    non_empty("name")?;
    let slug = obj.get("slug")?.as_str()?;
    if slug.is_empty() {
        return None;
    }
    if !valid_release_date(obj.get("release_date")?) {
        return None;
    }
    if !obj.get("hardware")?.is_object() {
        return None;
    }
    if obj.get("tier")?.as_str()? != GROUPED_INDEX_TIER {
        return None;
    }
    // Sources: a non-empty array of provenance OBJECTS only (plain
    // strings are not accepted). Each entry is {name, url, urls}
    // with no other keys and a non-empty name; `url`/`urls`, when
    // present, must carry valid provenance URLs. At least one
    // entry in the record must carry a provenance URL.
    let sources = obj.get("sources")?.as_array()?;
    if sources.is_empty() {
        return None;
    }
    let mut record_has_url = false;
    for entry in sources {
        let entry = entry.as_object()?;
        if entry.is_empty() {
            return None;
        }
        if !entry
            .keys()
            .all(|k| k == "name" || k == "url" || k == "urls")
        {
            return None;
        }
        let name = entry.get("name")?.as_str()?;
        if name.is_empty() {
            return None;
        }
        if let Some(url) = entry.get("url") {
            if !valid_provenance_url(url) {
                return None;
            }
            record_has_url = true;
        }
        if let Some(urls) = entry.get("urls") {
            let urls = urls.as_array()?;
            if urls.is_empty() || !urls.iter().all(valid_provenance_url) {
                return None;
            }
            record_has_url = true;
        }
    }
    if !record_has_url {
        return None;
    }
    // OS: exactly the documented key set; `family` is required and
    // must come from the schema's controlled vocabulary (SCHEMA
    // rule 9). The remaining fields follow their documented
    // types/nullability: version/codename/raw are strings or null
    // (never empty placeholders), go_edition is a boolean or null.
    // There is no `os.name` in the schema; it is never required.
    const OS_KEYS: [&str; 5] = ["family", "version", "codename", "go_edition", "raw"];
    const OS_FAMILIES: [&str; 8] = [
        "Android",
        "iOS",
        "HarmonyOS",
        "Feature phone",
        "Windows Mobile",
        "Symbian",
        "BlackBerry OS",
        "Unknown",
    ];
    let os = obj.get("os")?.as_object()?;
    if !os.keys().all(|k| OS_KEYS.contains(&k.as_str())) {
        return None;
    }
    let family = os.get("family")?.as_str()?;
    if !OS_FAMILIES.contains(&family) {
        return None;
    }
    for key in ["version", "codename", "raw"] {
        match os.get(key) {
            None | Some(serde_json::Value::Null) => {}
            Some(v) => {
                let s = v.as_str()?;
                if s.is_empty() {
                    return None;
                }
            }
        }
    }
    match os.get("go_edition") {
        None | Some(serde_json::Value::Null) => {}
        Some(v) if v.is_boolean() => {}
        Some(_) => return None,
    }
    Some(slug.to_string())
}

fn read_file_impl(root: &Path, area: &str, id: &str, name: &str) -> Result<Vec<u8>, String> {
    if !valid_file_name(name) {
        return err("catalog store: unknown file name");
    }
    let dir = area_dir(root, area, id)?;
    reject_symlink(&root.join(area))?;
    reject_symlink(&dir)?;
    let path = dir.join(name);
    reject_symlink(&path)?;
    let md = fs::metadata(&path).map_err(|e| format!("catalog store: cannot stat {}: {e}", path.display()))?;
    if !md.is_file() {
        return err("catalog store: expected a regular file");
    }
    fs::read(&path).map_err(|e| format!("catalog store: cannot read {}: {e}", path.display()))
}

fn promote_impl(root: &Path, id: &str) -> Result<(), String> {
    let staging = area_dir(root, "staging", id)?;
    let snapshot = area_dir(root, "snapshots", id)?;
    reject_symlink(&root.join("staging"))?;
    reject_symlink(&root.join("snapshots"))?;
    reject_symlink(&staging)?;
    if !staging.is_dir() {
        return err("catalog store: no staging directory for this release");
    }
    // A verified snapshot is never overwritten: any existing object
    // at the destination (file, directory or link) refuses promotion.
    if fs::symlink_metadata(&snapshot).is_ok() {
        return err("catalog store: snapshot already exists for this release");
    }
    fs::rename(&staging, &snapshot)
        .map_err(|e| format!("catalog store: promotion failed: {e}"))?;
    sync_dir(&root.join("snapshots"));
    sync_dir(&root.join("staging"));
    Ok(())
}

/// The pointer swap, ordered so recovery information survives a crash
/// at any point (Phase 5.4.8.3 Amendment B): preserve the current
/// pointer into pointer.previous.json (temp + sync + rename + dir
/// sync), then write the new pointer the same way. A crash leaves the
/// old or the new pointer — never a torn one, and never neither.
fn commit_pointer_impl(
    root: &Path,
    bytes: &[u8],
    preserve_current: bool,
    expected_current_sha256: Option<&str>,
) -> Result<(), String> {
    if bytes.is_empty() || bytes.len() > MAX_POINTER_BYTES {
        return err("catalog store: pointer has an invalid size");
    }
    // Held for the entire critical section below (see
    // POINTER_COMMIT_LOCK). Poison-tolerant: a panicked earlier
    // commit must not brick every later one — the on-disk write
    // order, not the lock, is what protects the data.
    let _commit_guard = POINTER_COMMIT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ensure_root(root)?;
    let current = root.join("pointer.json");
    let previous = root.join("pointer.previous.json");
    reject_symlink(&current)?;
    reject_symlink(&previous)?;

    // Optimistic concurrency (Finding B follow-up): the caller's
    // preservation judgment was made against a specific current
    // pointer, identified by the SHA-256 of its raw bytes (None when
    // no pointer existed at assessment time). If the pointer on disk
    // is not exactly the assessed one, refuse the commit BEFORE
    // writing anything and let the caller re-assess — a stale
    // judgment must never overwrite a valid backup.
    let current_bytes = match fs::read(&current) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return err(&format!("catalog store: cannot read current pointer: {e}")),
    };
    if current_bytes.is_some() {
        let md = fs::metadata(&current)
            .map_err(|e| format!("catalog store: cannot stat current pointer: {e}"))?;
        if !md.is_file() {
            return err("catalog store: pointer.json is not a regular file");
        }
    }
    let actual_sha256 = current_bytes.as_deref().map(sha256_hex);
    if actual_sha256.as_deref() != expected_current_sha256 {
        return err(
            "catalog store: pointer changed since assessment; re-assess before committing",
        );
    }

    // preserve_current is the caller's verified judgment (Phase
    // 5.4.8.3 correction, Finding B): the TypeScript pipeline passes
    // true only when the current pointer parses AND its snapshot
    // fully re-verifies. When the current pointer is corrupt, copying
    // it over the backup would destroy the last-known-good recovery
    // record — so the existing backup is left exactly as it stands.
    // The bytes preserved are exactly the bytes whose hash matched
    // the assessment above.
    if preserve_current {
        if let Some(old) = &current_bytes {
            let tmp = root.join("pointer.previous.json.tmp");
            write_file_sync(&tmp, old)?;
            fs::rename(&tmp, &previous)
                .map_err(|e| format!("catalog store: cannot preserve previous pointer: {e}"))?;
            sync_dir(root);
        }
    }

    let tmp = root.join("pointer.json.tmp");
    write_file_sync(&tmp, bytes)?;
    fs::rename(&tmp, &current)
        .map_err(|e| format!("catalog store: cannot replace pointer: {e}"))?;
    sync_dir(root);
    Ok(())
}

/// The bundled-state marker (Phase 5.4.8.4, Amendment A): the pointer
/// content that authoritatively declares "the bundled catalog is the
/// active catalog". Written as the current pointer by the restore
/// operation, atomically, under the same commit lock — the resolver
/// treats it as final and ignores any remaining remote backup.
pub const BUNDLED_MARKER: &[u8] = br#"{"source":"bundled"}"#;

/// Restore the bundled catalog, atomically: under the commit lock,
/// replace the current pointer with the bundled-state marker (temp +
/// sync + rename + directory sync), then remove the backup pointer.
/// A crash before the rename leaves the old state untouched; a crash
/// after it leaves the marker governing, with any leftover backup
/// pointer ignored by the resolver and any leftover snapshots inert
/// orphans. Snapshot removal is the caller's follow-up, deliberately
/// outside the atomic step.
fn restore_bundled_impl(root: &Path) -> Result<(), String> {
    let _commit_guard = POINTER_COMMIT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    ensure_root(root)?;
    let current = root.join("pointer.json");
    let previous = root.join("pointer.previous.json");
    reject_symlink(&current)?;
    reject_symlink(&previous)?;
    let tmp = root.join("pointer.json.tmp");
    write_file_sync(&tmp, BUNDLED_MARKER)?;
    fs::rename(&tmp, &current)
        .map_err(|e| format!("catalog store: cannot write bundled marker: {e}"))?;
    sync_dir(root);
    match fs::remove_file(&previous) {
        Ok(()) => sync_dir(root),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return err(&format!(
                "catalog store: cannot remove backup pointer: {e}"
            ))
        }
    }
    Ok(())
}

fn read_pointer_impl(root: &Path, which: &str) -> Result<Option<Vec<u8>>, String> {
    let name = match which {
        "current" => "pointer.json",
        "previous" => "pointer.previous.json",
        _ => return err("catalog store: unknown pointer selector"),
    };
    let path = root.join(name);
    reject_symlink(&path)?;
    match fs::read(&path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => err(format!("catalog store: cannot read pointer: {e}")),
    }
}

fn discard_impl(root: &Path, area: &str, id: &str) -> Result<(), String> {
    let dir = area_dir(root, area, id)?;
    match fs::symlink_metadata(&dir) {
        Ok(md) if md.file_type().is_symlink() => {
            // Remove the link itself, never its target.
            fs::remove_file(&dir).map_err(|e| format!("catalog store: cannot discard: {e}"))?;
        }
        Ok(md) if md.is_dir() => {
            fs::remove_dir_all(&dir).map_err(|e| format!("catalog store: cannot discard: {e}"))?;
        }
        Ok(_) => return err("catalog store: unexpected object in the store"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return err(format!("catalog store: cannot discard: {e}")),
    }
    Ok(())
}

fn list_snapshots_impl(root: &Path) -> Result<Vec<String>, String> {
    let dir = root.join("snapshots");
    reject_symlink(&dir)?;
    let mut out = Vec::new();
    let entries = match fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
        Err(e) => return err(format!("catalog store: cannot list snapshots: {e}")),
    };
    for entry in entries {
        let entry = entry.map_err(|e| format!("catalog store: cannot list snapshots: {e}"))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let ft = entry.file_type().map_err(|e| format!("catalog store: cannot list: {e}"))?;
        if ft.is_dir() && !ft.is_symlink() && valid_release_id(&name) {
            out.push(name);
        }
    }
    out.sort();
    Ok(out)
}

/// A completed discovery response: the HTTP status, the raw body
/// bytes, and the rate-limit header family (v2.3.0 Stage 1) — the
/// only headers the TypeScript classification reads. What the
/// status means — and whether the body is a well-formed catalog
/// offer — is the TypeScript validation pipeline's judgment,
/// exactly as it was over the webview fetch; this transport only
/// moves bytes and reports transport failures.
#[derive(Serialize)]
pub struct CatalogDiscoveryReply {
    pub status: u16,
    pub body: Vec<u8>,
    #[serde(rename = "retryAfter")]
    pub retry_after: Option<String>,
    #[serde(rename = "rateLimitReset")]
    pub rate_limit_reset: Option<String>,
    #[serde(rename = "rateLimitRemaining")]
    pub rate_limit_remaining: Option<String>,
}

/// The redirect-hop budget for the fixed-URL fetches (v2.3.0
/// Stage 1): redirects are followed manually so EVERY hop can be
/// validated, and the chain is finite — a redirect loop is a
/// transport failure, never an infinite fetch.
const MAX_FIXED_FETCH_HOPS: usize = 3;

/// Validate one hop of a fixed-URL fetch: the URL must stay on the
/// endpoint's own origin (same scheme, host and port — the fixed
/// endpoints are single questions to single hosts, so a hop
/// anywhere else means the question changed), carry no userinfo
/// and no explicitly written port in its authority. The production
/// endpoints are HTTPS constants; the scheme is taken from the
/// endpoint itself so the loopback test doubles keep working.
fn validate_fixed_hop(origin: &url::Url, raw: &str) -> Result<url::Url, String> {
    let scheme_end = raw.find("://").ok_or("catalog fetch: URL has no scheme")?;
    let after_scheme = &raw[scheme_end + 3..];
    let authority_end = after_scheme
        .find(|c| c == '/' || c == '?' || c == '#')
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if authority.contains('@') {
        return err("catalog fetch: URL must not carry userinfo");
    }
    // An explicitly written port is refused when the origin has
    // none (the production case); a loopback test origin carries
    // its own port, which the hop must then match exactly below.
    if origin.port().is_none() && authority.contains(':') {
        return err("catalog fetch: URL must not carry an explicit port");
    }
    let parsed = url::Url::parse(raw).map_err(|_| "catalog fetch: URL is not parseable".to_string())?;
    if parsed.scheme() != origin.scheme()
        || parsed.host_str() != origin.host_str()
        || parsed.port() != origin.port()
    {
        return err("catalog fetch: redirect left the endpoint's origin");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return err("catalog fetch: URL must not carry userinfo");
    }
    Ok(parsed)
}

/// One fixed-URL fetch (v2.3.0 Stage 1, generalizing the 5.4.8.6
/// discovery transport): the endpoint is a compile-time constant of
/// the calling command — never caller input. Redirects are
/// followed manually, every hop validated against the endpoint's
/// origin, at most MAX_FIXED_FETCH_HOPS times. The body is counted
/// as it arrives and aborted the moment it exceeds `max_bytes`.
/// Any completed non-redirect response — including an HTTP error
/// status — is returned for the caller to judge, with the
/// rate-limit headers captured for classification.
async fn fetch_fixed_impl(
    endpoint: &str,
    max_bytes: u64,
    accept: Option<&str>,
    timeout: Duration,
) -> Result<CatalogDiscoveryReply, String> {
    let origin = url::Url::parse(endpoint).map_err(|_| "catalog fetch: endpoint is not parseable".to_string())?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()
        .map_err(|e| format!("catalog fetch: cannot build client: {e}"))?;
    let mut current = origin.clone();
    let mut hops = 0usize;
    loop {
        let mut request = client
            .get(current.clone())
            .header(reqwest::header::USER_AGENT, DISCOVERY_USER_AGENT);
        if let Some(accept) = accept {
            request = request.header(reqwest::header::ACCEPT, accept);
        }
        let mut resp = request
            .send()
            .await
            .map_err(|e| format!("catalog fetch: request failed: {e}"))?;
        let status = resp.status();
        if status.is_redirection() {
            if hops >= MAX_FIXED_FETCH_HOPS {
                return err("catalog fetch: too many redirects");
            }
            let location = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or("catalog fetch: redirect without a Location header")?;
            let next = current
                .join(location)
                .map_err(|_| "catalog fetch: redirect Location is not a valid URL".to_string())?;
            current = validate_fixed_hop(&origin, next.as_str())?;
            hops += 1;
            continue;
        }
        let header = |name: reqwest::header::HeaderName| -> Option<String> {
            resp.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned)
        };
        let reply = CatalogDiscoveryReply {
            status: status.as_u16(),
            body: Vec::new(),
            retry_after: header(reqwest::header::RETRY_AFTER),
            rate_limit_reset: header(reqwest::header::HeaderName::from_static("x-ratelimit-reset")),
            rate_limit_remaining: header(reqwest::header::HeaderName::from_static("x-ratelimit-remaining")),
        };
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("catalog fetch: response read failed: {e}"))?
        {
            if buf.len() as u64 + chunk.len() as u64 > max_bytes {
                return err("catalog fetch: response exceeds the size cap");
            }
            buf.extend_from_slice(&chunk);
        }
        return Ok(CatalogDiscoveryReply { body: buf, ..reply });
    }
}

/// The releases-latest discovery request (Phase 5.4.8.6 shape,
/// Stage 1 transport): one bounded question to the fixed endpoint.
async fn discover_latest_impl(
    endpoint: &str,
    max_bytes: u64,
) -> Result<CatalogDiscoveryReply, String> {
    fetch_fixed_impl(
        endpoint,
        max_bytes,
        Some("application/vnd.github+json"),
        Duration::from_secs(30),
    )
    .await
}

// ---- Tauri commands (thin wrappers: resolve the root, delegate) ----

#[tauri::command]
pub async fn catalog_store_download(
    release_id: String,
    file_name: String,
    url: String,
    max_bytes: u64,
) -> Result<u64, String> {
    let root = store_root()?;
    download_command(&root, &release_id, &file_name, &url, max_bytes).await
}

/// Stream the Tier-2 grouped index into staging (v2.3.0 Stage 1):
/// the file name is fixed here, the URL is validated against the
/// catalog asset policy at every redirect hop, and
/// `total_staging_bytes` — the complete staging operation's size,
/// computed by the caller from the verified manifest — is
/// prechecked against the disk's free space before any byte moves.
#[tauri::command]
pub async fn catalog_store_download_streamed(
    release_id: String,
    url: String,
    total_staging_bytes: u64,
) -> Result<u64, String> {
    let root = store_root()?;
    download_grouped_impl(&root, &release_id, &url, total_staging_bytes).await
}

/// Re-validate a stored grouped index (v2.3.0 Stage 1): one native
/// streaming pass over the whole document — SHA-256 plus complete
/// structural validation — against the signed manifest's declared
/// size, hash and schema version. Ok(None) on any deviation.
#[tauri::command]
pub async fn catalog_store_validate_grouped(
    area: String,
    release_id: String,
    expected_size: u64,
    expected_sha256: String,
    expected_schema_version: u64,
) -> Result<Option<CatalogGroupedValidation>, String> {
    let root = store_root()?;
    tokio::task::spawn_blocking(move || {
        validate_grouped_impl(
            &root,
            &area,
            &release_id,
            expected_size,
            &expected_sha256,
            expected_schema_version,
        )
    })
    .await
    .map_err(|e| format!("catalog store: grouped validation task failed: {e}"))?
}

/* ------------------------------------------------------------------ */
/* Check-history bookkeeping (v2.3.0 Stage 1): the check record      */
/* moves from webview localStorage into the catalog-store domain,    */
/* so it survives reinstalls of the webview state and is owned by    */
/* the same durable store as the catalog itself. It is bookkeeping   */
/* only — nothing in the trust or activation path reads it.          */
/* ------------------------------------------------------------------ */

const CHECK_HISTORY_FILE: &str = "check-history.json";
const CHECK_HISTORY_MAX_BYTES: usize = 4096;

fn read_check_history_impl(root: &Path) -> Result<Option<Vec<u8>>, String> {
    ensure_root(root)?;
    let path = root.join(CHECK_HISTORY_FILE);
    reject_symlink(&path)?;
    match fs::read(&path) {
        Ok(bytes) if bytes.len() <= CHECK_HISTORY_MAX_BYTES => Ok(Some(bytes)),
        // An oversized record is corrupt by definition: report it
        // as absent so the caller starts from an empty record
        // instead of trusting malformed bookkeeping.
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => err(format!("catalog store: cannot read check history: {e}")),
    }
}

fn write_check_history_impl(root: &Path, bytes: &[u8]) -> Result<(), String> {
    ensure_root(root)?;
    if bytes.len() > CHECK_HISTORY_MAX_BYTES {
        return err("catalog store: check history exceeds its size cap");
    }
    // The same single-writer lock and durable ordering as the
    // pointer commit: temp file -> sync -> rename -> directory sync.
    let _guard = POINTER_COMMIT_LOCK
        .lock()
        .map_err(|_| "catalog store: commit lock poisoned".to_string())?;
    let path = root.join(CHECK_HISTORY_FILE);
    reject_symlink(&path)?;
    let tmp = root.join("check-history.json.tmp");
    reject_symlink(&tmp)?;
    write_file_sync(&tmp, bytes)?;
    fs::rename(&tmp, &path)
        .map_err(|e| format!("catalog store: cannot replace check history: {e}"))?;
    sync_dir(root);
    Ok(())
}

#[tauri::command]
pub fn catalog_store_read_check_history() -> Result<Option<Vec<u8>>, String> {
    let root = store_root()?;
    read_check_history_impl(&root)
}

#[tauri::command]
pub fn catalog_store_write_check_history(bytes: Vec<u8>) -> Result<(), String> {
    let root = store_root()?;
    write_check_history_impl(&root, &bytes)
}

/* ------------------------------------------------------------------ */
/* Staged-update record (v2.3.0 Stage 6C): the downloaded-and-      */
/* verified catalog chain waiting for the user's activation         */
/* approval survives restarts through this record. Bookkeeping      */
/* only, exactly like the check history: the record's shape is the  */
/* TypeScript side's business, and commit re-verifies every staged  */
/* byte before the pointer can move, so a tampered record can at    */
/* worst produce a refused activation.                              */
/* ------------------------------------------------------------------ */

const STAGED_RECORD_FILE: &str = "staged.json";
/// Generous next to the check history's cap: a staged chain record
/// carries each step's offer and, for removal-bearing steps, the
/// authenticated removal lists.
const STAGED_RECORD_MAX_BYTES: usize = 4 * 1024 * 1024;

fn read_staged_record_impl(root: &Path) -> Result<Option<Vec<u8>>, String> {
    ensure_root(root)?;
    let path = root.join(STAGED_RECORD_FILE);
    reject_symlink(&path)?;
    match fs::read(&path) {
        Ok(bytes) if bytes.len() <= STAGED_RECORD_MAX_BYTES => Ok(Some(bytes)),
        // Oversized is corrupt by definition: report absent so the
        // caller discards the staging it named instead of trusting
        // malformed bookkeeping.
        Ok(_) => Ok(None),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => err(format!("catalog store: cannot read staged record: {e}")),
    }
}

fn write_staged_record_impl(root: &Path, bytes: &[u8]) -> Result<(), String> {
    ensure_root(root)?;
    if bytes.len() > STAGED_RECORD_MAX_BYTES {
        return err("catalog store: staged record exceeds its size cap");
    }
    let _guard = POINTER_COMMIT_LOCK
        .lock()
        .map_err(|_| "catalog store: commit lock poisoned".to_string())?;
    let path = root.join(STAGED_RECORD_FILE);
    reject_symlink(&path)?;
    let tmp = root.join("staged.json.tmp");
    reject_symlink(&tmp)?;
    write_file_sync(&tmp, bytes)?;
    fs::rename(&tmp, &path)
        .map_err(|e| format!("catalog store: cannot replace staged record: {e}"))?;
    sync_dir(root);
    Ok(())
}

fn clear_staged_record_impl(root: &Path) -> Result<(), String> {
    ensure_root(root)?;
    let _guard = POINTER_COMMIT_LOCK
        .lock()
        .map_err(|_| "catalog store: commit lock poisoned".to_string())?;
    let path = root.join(STAGED_RECORD_FILE);
    reject_symlink(&path)?;
    match fs::remove_file(&path) {
        Ok(()) => {
            sync_dir(root);
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => err(format!("catalog store: cannot clear staged record: {e}")),
    }
}

#[tauri::command]
pub fn catalog_store_read_staged() -> Result<Option<Vec<u8>>, String> {
    let root = store_root()?;
    read_staged_record_impl(&root)
}

#[tauri::command]
pub fn catalog_store_write_staged(bytes: Vec<u8>) -> Result<(), String> {
    let root = store_root()?;
    write_staged_record_impl(&root, &bytes)
}

#[tauri::command]
pub fn catalog_store_clear_staged() -> Result<(), String> {
    let root = store_root()?;
    clear_staged_record_impl(&root)
}

#[tauri::command]
pub fn catalog_store_read_file(
    area: String,
    release_id: String,
    file_name: String,
) -> Result<Vec<u8>, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    read_file_impl(&root, &area, &release_id, &file_name)
}

#[tauri::command]
pub fn catalog_store_promote(release_id: String) -> Result<(), String> {
    let root = store_root()?;
    ensure_root(&root)?;
    promote_impl(&root, &release_id)
}

#[tauri::command]
pub fn catalog_store_commit_pointer(
    pointer: Vec<u8>,
    preserve_current: bool,
    expected_current_sha256: Option<String>,
) -> Result<(), String> {
    let root = store_root()?;
    commit_pointer_impl(&root, &pointer, preserve_current, expected_current_sha256.as_deref())
}

#[tauri::command]
pub fn catalog_store_read_pointer(which: String) -> Result<Option<Vec<u8>>, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    read_pointer_impl(&root, &which)
}

/* ---- Write-boundary reads (v2.3.0 Stage 2C) --------------------
 * The profile-write boundary re-derives catalog selections against
 * the active verified snapshot (see catalog_store_boundary.rs).
 * These are the store's own read primitives, exposed crate-locally
 * — same root confinement, same release-ID and file-name
 * validation as the Tauri command surface; nothing new is
 * reachable from outside the process. */

pub(crate) fn boundary_read_pointer(which: &str) -> Result<Option<Vec<u8>>, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    read_pointer_impl(&root, which)
}

pub(crate) fn boundary_read_snapshot_file(
    release_id: &str,
    name: &str,
) -> Result<Vec<u8>, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    read_file_impl(&root, "snapshots", release_id, name)
}

pub(crate) fn boundary_snapshot_file_path(
    release_id: &str,
    name: &str,
) -> Result<PathBuf, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    if !valid_file_name(name) {
        return err("catalog store: unknown file name");
    }
    Ok(area_dir(&root, "snapshots", release_id)?.join(name))
}

#[tauri::command]
pub fn catalog_store_restore_bundled() -> Result<(), String> {
    let root = store_root()?;
    restore_bundled_impl(&root)
}

#[tauri::command]
pub fn catalog_store_discard(area: String, release_id: String) -> Result<(), String> {
    let root = store_root()?;
    ensure_root(&root)?;
    discard_impl(&root, &area, &release_id)
}

#[tauri::command]
pub fn catalog_store_list_snapshots() -> Result<Vec<String>, String> {
    let root = store_root()?;
    ensure_root(&root)?;
    list_snapshots_impl(&root)
}

/// Discovery transport (Phase 5.4.8.6 fix): asks the one fixed
/// releases-latest question over the native HTTP stack and returns
/// the raw reply. No store access, no filesystem, no caller input.
#[tauri::command]
pub async fn catalog_discover_latest() -> Result<CatalogDiscoveryReply, String> {
    discover_latest_impl(DISCOVERY_ENDPOINT, MAX_DISCOVERY_BYTES).await
}

/// Pointer transport (v2.3.0 Stage 1): fetches the catalog
/// discovery pointer from one of its two fixed locations. The
/// caller names the source ("pages" or "raw") — never a URL — and
/// the reply is the raw response for the TypeScript pipeline to
/// validate; a non-200 status is a reply, not an error, exactly as
/// with discovery. No store access, no filesystem.
#[tauri::command]
pub async fn catalog_fetch_pointer(source: String) -> Result<CatalogDiscoveryReply, String> {
    let endpoint = match source.as_str() {
        "pages" => POINTER_PAGES_URL,
        "raw" => POINTER_RAW_URL,
        _ => return err("catalog fetch: unknown pointer source"),
    };
    fetch_fixed_impl(endpoint, MAX_POINTER_FETCH_BYTES, None, Duration::from_secs(10)).await
}

/// Archival release-list transport (v2.3.0 Stage 1): the bounded
/// fallback for chain reconstruction when the pointer's history
/// cannot establish the catch-up path. One fixed question, one
/// page, no pagination.
#[tauri::command]
pub async fn catalog_discover_release_list() -> Result<CatalogDiscoveryReply, String> {
    fetch_fixed_impl(
        RELEASE_LIST_ENDPOINT,
        MAX_RELEASE_LIST_BYTES,
        Some("application/vnd.github+json"),
        Duration::from_secs(30),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;
    use std::io::Write as _;
    use std::net::TcpListener;

    fn temp_root(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "nexora-catalog-store-{tag}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn catalog_store_release_id_validation() {
        assert!(valid_release_id("2026.12.15.1"));
        assert!(valid_release_id("2026.11.28.3"));
        assert!(!valid_release_id("2026.12.15"));
        assert!(!valid_release_id("2026.12.15.1.2"));
        assert!(!valid_release_id("../2026.12.15.1"));
        assert!(!valid_release_id("2026.12.15.1/.."));
        assert!(!valid_release_id("2026.1.15.1"));
        assert!(!valid_release_id("abcd.12.15.1"));
        assert!(!valid_release_id(""));
        assert!(!valid_release_id("2026.12.15."));
    }

    /* ---- Tier-2 grouped index validation (v2.3.0 Stage 1) ---- */

    fn grouped_doc(records: &[(&str, &str)], declared: Option<usize>) -> Vec<u8> {
        let total = declared.unwrap_or(records.len());
        let mut s = format!(
            "{{\"meta\":{{\"artifact\":\"nexora-standard-device-database\",\"version\":1,\"built\":\"2026-12-05\",\"total_devices\":{total}}},\"devices\":["
        );
        for (i, (slug, tier)) in records.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&format!(
                "{{\"brand\":\"samsung\",\"brand_display\":\"Samsung\",\"hardware\":{{\"codename\":\"x\"}},\"name\":\"Fixture {slug}\",\"os\":{{\"family\":\"Android\",\"version\":\"14\",\"codename\":null,\"go_edition\":null,\"raw\":\"Google Android 14\"}},\"release_date\":\"2024-01-01\",\"slug\":\"{slug}\",\"sources\":[{{\"name\":\"techapi\",\"url\":\"https://example.com/devices/{slug}\",\"urls\":[\"https://example.com/devices/{slug}\"]}}],\"tier\":\"{tier}\"}}"
            ));
        }
        s.push_str("]}");
        s.into_bytes()
    }

    fn write_grouped(root: &Path, bytes: &[u8]) {
        let dir = root.join("snapshots").join("2026.12.15.1");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("devices.standard.json"), bytes).unwrap();
    }

    fn validate_fixture(root: &Path, bytes: &[u8]) -> Option<CatalogGroupedValidation> {
        validate_grouped_impl(
            root,
            "snapshots",
            "2026.12.15.1",
            bytes.len() as u64,
            &sha256_hex(bytes),
            1,
        )
        .unwrap()
    }

    #[test]
    fn grouped_validation_accepts_a_well_formed_document() {
        let root = temp_root("grouped-ok");
        let bytes = grouped_doc(&[("a-1", "grouped-index"), ("a-2", "grouped-index")], None);
        write_grouped(&root, &bytes);
        let v = validate_fixture(&root, &bytes).expect("a well-formed document must attest");
        assert_eq!(v.device_count, 2);
        assert_eq!(v.size_bytes, bytes.len() as u64);
        assert_eq!(v.sha256, sha256_hex(&bytes));
    }

    #[test]
    fn grouped_validation_rejects_hash_size_and_missing() {
        let root = temp_root("grouped-hash");
        let bytes = grouped_doc(&[("a-1", "grouped-index")], None);
        write_grouped(&root, &bytes);
        // Wrong expected hash.
        assert!(validate_grouped_impl(&root, "snapshots", "2026.12.15.1", bytes.len() as u64, &"0".repeat(64), 1)
            .unwrap()
            .is_none());
        // Wrong expected size.
        assert!(validate_grouped_impl(&root, "snapshots", "2026.12.15.1", 5, &sha256_hex(&bytes), 1)
            .unwrap()
            .is_none());
        // Missing file entirely.
        let empty = temp_root("grouped-missing");
        assert!(validate_grouped_impl(&empty, "snapshots", "2026.12.15.1", bytes.len() as u64, &sha256_hex(&bytes), 1)
            .unwrap()
            .is_none());
    }

    #[test]
    fn grouped_validation_rejects_structural_deviations() {
        // Each case passes its OWN size+hash, so only the structural
        // validation can reject it.
        let cases: Vec<Vec<u8>> = vec![
            // Truncated mid-record.
            grouped_doc(&[("a-1", "grouped-index")], None)[..60].to_vec(),
            // Declared total disagrees with the record array.
            grouped_doc(&[("a-1", "grouped-index")], Some(2)),
            // Duplicate slug.
            grouped_doc(&[("a-1", "grouped-index"), ("a-1", "grouped-index")], None),
            // Wrong tier on a record.
            grouped_doc(&[("a-1", "curated")], None),
            // Trailing garbage after the document.
            {
                let mut b = grouped_doc(&[("a-1", "grouped-index")], None);
                b.extend_from_slice(b" garbage");
                b
            },
        ];
        for (i, bytes) in cases.iter().enumerate() {
            let root = temp_root(&format!("grouped-bad-{i}"));
            write_grouped(&root, bytes);
            assert!(validate_fixture(&root, bytes).is_none(), "case {i} must not attest");
        }
        // Wrong schema version expectation.
        let root = temp_root("grouped-version");
        let bytes = grouped_doc(&[("a-1", "grouped-index")], None);
        write_grouped(&root, &bytes);
        assert!(validate_grouped_impl(&root, "snapshots", "2026.12.15.1", bytes.len() as u64, &sha256_hex(&bytes), 2)
            .unwrap()
            .is_none());
    }

    /* ---- Corrected grouped schema contract (Stage 1 amendment) ---- */

    const GOOD_OS: &str = "{\"family\":\"Android\",\"version\":\"14\",\"codename\":null,\"go_edition\":null,\"raw\":\"Google Android 14\"}";
    const GOOD_SOURCES: &str = "[{\"name\":\"techapi\",\"url\":\"https://example.com/devices/a-1\",\"urls\":[\"https://example.com/devices/a-1\"]}]";

    fn grouped_doc_raw(record: &str) -> Vec<u8> {
        format!(
            "{{\"meta\":{{\"artifact\":\"nexora-standard-device-database\",\"version\":1,\"total_devices\":1}},\"devices\":[{record}]}}"
        )
        .into_bytes()
    }

    fn fixture_record(os: &str, release_date: &str, sources: &str) -> String {
        format!(
            "{{\"brand\":\"samsung\",\"brand_display\":\"Samsung\",\"hardware\":{{}},\"name\":\"Fixture a-1\",\"os\":{os},\"release_date\":{release_date},\"slug\":\"a-1\",\"sources\":{sources},\"tier\":\"grouped-index\"}}"
        )
    }

    #[test]
    fn grouped_validation_accepts_the_documented_shapes() {
        let cases: Vec<String> = vec![
            // Baseline real shape.
            fixture_record(GOOD_OS, "\"2024-01-01\"", GOOD_SOURCES),
            // release_date may be null (398 real records carry null).
            fixture_record(GOOD_OS, "null", GOOD_SOURCES),
            // Leap day is a real calendar date.
            fixture_record(GOOD_OS, "\"2024-02-29\"", GOOD_SOURCES),
            // A name-only secondary entry (the real file's LineageOS
            // lineage notes) is valid alongside a URL-bearing entry.
            fixture_record(
                GOOD_OS,
                "\"2024-01-01\"",
                "[{\"name\":\"techapi\",\"url\":\"https://example.com/devices/a-1\"},{\"name\":\"lineageos\"}]",
            ),
            // Documented nullability: version/codename null,
            // go_edition true.
            fixture_record(
                "{\"family\":\"Android\",\"version\":null,\"codename\":\"Upside Down Cake\",\"go_edition\":true,\"raw\":\"Google Android\"}",
                "\"2024-01-01\"",
                GOOD_SOURCES,
            ),
        ];
        for (i, record) in cases.iter().enumerate() {
            let root = temp_root(&format!("grouped-shape-ok-{i}"));
            let bytes = grouped_doc_raw(record);
            write_grouped(&root, &bytes);
            assert!(
                validate_fixture(&root, &bytes).is_some(),
                "documented shape case {i} must attest"
            );
        }
    }

    #[test]
    fn grouped_validation_rejects_corrected_schema_deviations() {
        // Each case passes its OWN size+hash, so only the record
        // contract can reject it.
        let cases: Vec<String> = vec![
            // Missing source URL: no entry carries a provenance URL.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\"}]"),
            // Empty source name.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"\",\"url\":\"https://example.com/x\"}]"),
            // Unexpected source property.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"url\":\"https://example.com/x\",\"extra\":1}]"),
            // Plain-string source entry: objects only.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[\"techapi\"]"),
            // Empty source object.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{}]"),
            // Empty URL string.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"url\":\"\"}]"),
            // Non-URL string in `url`.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"url\":\"not a url\"}]"),
            // Empty `urls` array.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"urls\":[]}]"),
            // Non-string element in `urls`.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"urls\":[\"https://example.com/x\",5]}]"),
            // A malformed URL in a SECOND entry rejects the record
            // even though the first entry carries a valid URL
            // (ratified clause, second corrective ruling: malformed
            // URL fields are never silently ignored just because
            // another entry is valid).
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"url\":\"https://example.com/x\"},{\"name\":\"other\",\"url\":\"not a url\"}]"),
            // Same for a malformed element inside a second entry's
            // `urls` array.
            fixture_record(GOOD_OS, "\"2024-01-01\"", "[{\"name\":\"techapi\",\"url\":\"https://example.com/x\"},{\"name\":\"other\",\"urls\":[\"https://example.com/y\",\"\"]}]"),
            // Sources not an array at all (malformed record).
            fixture_record(GOOD_OS, "\"2024-01-01\"", "{\"name\":\"techapi\"}"),
            // Invalid OS family (outside the schema vocabulary).
            fixture_record("{\"family\":\"BeOS\",\"version\":null,\"codename\":null,\"go_edition\":null,\"raw\":\"BeOS\"}", "\"2024-01-01\"", GOOD_SOURCES),
            // Empty OS family.
            fixture_record("{\"family\":\"\",\"version\":null,\"codename\":null,\"go_edition\":null,\"raw\":\"x\"}", "\"2024-01-01\"", GOOD_SOURCES),
            // OS family missing entirely.
            fixture_record("{\"version\":\"14\"}", "\"2024-01-01\"", GOOD_SOURCES),
            // Unexpected OS property (the old assumed `name` key).
            fixture_record("{\"family\":\"Android\",\"name\":\"Android\",\"version\":\"14\"}", "\"2024-01-01\"", GOOD_SOURCES),
            // OS version with the wrong type.
            fixture_record("{\"family\":\"Android\",\"version\":14}", "\"2024-01-01\"", GOOD_SOURCES),
            // go_edition with the wrong type.
            fixture_record("{\"family\":\"Android\",\"go_edition\":\"yes\"}", "\"2024-01-01\"", GOOD_SOURCES),
            // Invalid calendar date.
            fixture_record(GOOD_OS, "\"2024-02-30\"", GOOD_SOURCES),
            // Feb 29 on a non-leap year.
            fixture_record(GOOD_OS, "\"2023-02-29\"", GOOD_SOURCES),
            // Arbitrary text as release_date.
            fixture_record(GOOD_OS, "\"not-a-date\"", GOOD_SOURCES),
            // Empty string as release_date.
            fixture_record(GOOD_OS, "\"\"", GOOD_SOURCES),
            // release_date with the wrong type.
            fixture_record(GOOD_OS, "20240101", GOOD_SOURCES),
            // release_date in a non-ISO shape.
            fixture_record(GOOD_OS, "\"2024-1-1\"", GOOD_SOURCES),
        ];
        for (i, record) in cases.iter().enumerate() {
            let root = temp_root(&format!("grouped-shape-bad-{i}"));
            let bytes = grouped_doc_raw(&record);
            write_grouped(&root, &bytes);
            assert!(
                validate_fixture(&root, &bytes).is_none(),
                "deviation case {i} must not attest"
            );
        }
    }

    /* ---- Real published artifact regression (Stage 1 amendment) ---- */

    /// Dedicated CI integration test (workflow
    /// catalog-grouped-real-artifact): runs ONLY when
    /// NEXORA_GROUPED_REAL_ARTIFACT names the downloaded seq-6
    /// grouped index; the workflow pins the bytes by exact size and
    /// SHA-256 BEFORE this test runs, and the test re-asserts both
    /// pins itself. With the variable set, a missing file or a
    /// validator rejection FAILS the test — a future validator
    /// change must never again reject the real published artifact.
    /// Without the variable (ordinary local/CI runs) it skips.
    #[test]
    fn grouped_validation_real_published_seq6_artifact() {
        let Ok(path) = std::env::var("NEXORA_GROUPED_REAL_ARTIFACT") else {
            return;
        };
        let bytes = fs::read(&path).expect("the pinned real artifact must be readable");
        assert_eq!(bytes.len() as u64, 68_926_996);
        assert_eq!(
            sha256_hex(&bytes),
            "96ad0529366e41681980131d673bbc77acabaa05ef0c47ea12a547bcc6774519"
        );
        let root = temp_root("grouped-real");
        write_grouped(&root, &bytes);
        let v = validate_fixture(&root, &bytes)
            .expect("the real published seq-6 grouped index must attest");
        assert_eq!(v.device_count, 92_864);
        // Brand groups recognized in the same bytes (test-side
        // count; the native attestation intentionally stays
        // count-only).
        let doc: serde_json::Value =
            serde_json::from_slice(&bytes).expect("the real artifact must parse");
        let brands: HashSet<&str> = doc["devices"]
            .as_array()
            .expect("devices must be an array")
            .iter()
            .map(|r| r["brand"].as_str().expect("brand must be a string"))
            .collect();
        assert_eq!(brands.len(), 179);
    }

    /// Attestation bridge for the TypeScript real-artifact
    /// pipeline suite (workflow catalog-real-artifacts; second
    /// corrective ruling). Runs ONLY when both
    /// NEXORA_GROUPED_REAL_ARTIFACT (the grouped index path) and
    /// NEXORA_GROUPED_ATTESTATION_OUT (the output path) are set:
    /// validates the file with THIS native validator and writes
    /// the resulting attestation as JSON, so the TS suite's
    /// staging pipeline consumes an attestation produced by the
    /// real validator over the real bytes — never a fixture and
    /// never a TS-side recomputation of the structure. The
    /// workflow pins the bytes against the signed manifest before
    /// this runs (exact size + SHA-256), and the TS suite binds
    /// the attestation to the signed manifest entry and to the
    /// stored bytes on its side; the expectation passed here is
    /// the file's own measured size/hash because the structural
    /// validation and the device count are what this bridge
    /// exists to carry across.
    #[test]
    fn grouped_validation_real_artifact_attestation_out() {
        let (Ok(path), Ok(out)) = (
            std::env::var("NEXORA_GROUPED_REAL_ARTIFACT"),
            std::env::var("NEXORA_GROUPED_ATTESTATION_OUT"),
        ) else {
            return;
        };
        let bytes = fs::read(&path).expect("the pinned real artifact must be readable");
        let root = temp_root("grouped-attestation");
        write_grouped(&root, &bytes);
        let v = validate_fixture(&root, &bytes)
            .expect("the real published grouped index must attest");
        let json = format!(
            "{{\"sizeBytes\":{},\"sha256\":\"{}\",\"deviceCount\":{}}}",
            v.size_bytes, v.sha256, v.device_count
        );
        fs::write(&out, json).expect("the attestation must be writable");
    }

    #[test]
    fn catalog_store_url_policy() {
        assert!(validate_asset_url("https://github.com/parkerlovealex/NEXORA/releases/download/x/devices.json").is_ok());
        assert!(validate_asset_url("https://objects.githubusercontent.com/asset/123").is_ok());
        // The host GitHub's release downloads actually redirect to
        // (verified against the real v2.1.8 release, 2026-12-02).
        assert!(validate_asset_url("https://release-assets.githubusercontent.com/github-production-release-asset/123/abc?sig=x").is_ok());
        // Lookalikes of every allowed host stay rejected.
        assert!(validate_asset_url("https://release-assets.githubusercontent.com.evil.example.com/x").is_err());
        assert!(validate_asset_url("https://notrelease-assets.githubusercontent.com/x").is_err());
        assert!(validate_asset_url("https://githubusercontent.com/x").is_err());
        assert!(validate_asset_url("https://release-assets.githubusercontent.com:443/x").is_err());
        assert!(validate_asset_url("https://user@release-assets.githubusercontent.com/x").is_err());
        // The default port written explicitly must be rejected even
        // though URL parsers normalize it away.
        assert!(validate_asset_url("https://github.com:443/x").is_err());
        assert!(validate_asset_url("https://github.com:444/x").is_err());
        assert!(validate_asset_url("https://objects.githubusercontent.com:443/x").is_err());
        assert!(validate_asset_url("https://user:pass@github.com/x").is_err());
        assert!(validate_asset_url("http://github.com/x").is_err());
        assert!(validate_asset_url("https://evil.example.com/x").is_err());
        assert!(validate_asset_url("https://github.com.evil.example.com/x").is_err());
    }

    #[test]
    fn catalog_store_pointer_commit_preserves_previous() {
        let root = temp_root("pointer");
        commit_pointer_impl(&root, br#"{"v":1}"#, true, None).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":1}"#);
        assert!(read_pointer_impl(&root, "previous").unwrap().is_none());
        commit_pointer_impl(&root, br#"{"v":2}"#, true, Some(&sha256_hex(br#"{"v":1}"#))).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":2}"#);
        assert_eq!(read_pointer_impl(&root, "previous").unwrap().unwrap(), br#"{"v":1}"#);
        assert!(commit_pointer_impl(&root, &vec![0u8; MAX_POINTER_BYTES + 1], true, None).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_store_pointer_commit_can_spare_the_backup() {
        // Finding B: when the caller has established the current
        // pointer is corrupt, the commit must NOT copy it over the
        // last-known-good backup.
        let root = temp_root("pointer-spare");
        commit_pointer_impl(&root, br#"{"v":1}"#, true, None).unwrap();
        commit_pointer_impl(&root, br#"{"v":2}"#, true, Some(&sha256_hex(br#"{"v":1}"#))).unwrap();
        // Current is now v2, backup is v1. A commit that spares the
        // backup replaces only the current pointer.
        commit_pointer_impl(&root, br#"{"v":3}"#, false, Some(&sha256_hex(br#"{"v":2}"#))).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":3}"#);
        assert_eq!(read_pointer_impl(&root, "previous").unwrap().unwrap(), br#"{"v":1}"#);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_store_pointer_commit_rejects_a_stale_assessment() {
        // Optimistic concurrency: the expected hash pins the exact
        // pointer bytes the caller assessed. Any divergence — changed
        // bytes, an unexpected pointer, a vanished pointer — rejects
        // the commit with NOTHING written.
        let root = temp_root("pointer-occ");
        commit_pointer_impl(&root, br#"{"v":1}"#, true, None).unwrap();
        commit_pointer_impl(&root, br#"{"v":2}"#, true, Some(&sha256_hex(br#"{"v":1}"#))).unwrap();
        // Current is v2, backup is v1. A commit assessed against v1
        // (stale) must be refused, leaving both pointers untouched.
        let stale = commit_pointer_impl(&root, br#"{"v":3}"#, true, Some(&sha256_hex(br#"{"v":1}"#)));
        assert!(stale.is_err());
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":2}"#);
        assert_eq!(read_pointer_impl(&root, "previous").unwrap().unwrap(), br#"{"v":1}"#);
        // Expecting "no pointer" while one exists is also a mismatch.
        assert!(commit_pointer_impl(&root, br#"{"v":3}"#, true, None).is_err());
        // And the correctly assessed commit still succeeds.
        commit_pointer_impl(&root, br#"{"v":3}"#, true, Some(&sha256_hex(br#"{"v":2}"#))).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":3}"#);
        assert_eq!(read_pointer_impl(&root, "previous").unwrap().unwrap(), br#"{"v":2}"#);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_store_simultaneous_commits_cannot_both_pass() {
        // Two threads commit different pointers, both assessed
        // against the same current pointer (v1). Serialization plus
        // the hash check guarantee exactly one wins: the loser
        // re-reads under the lock, sees the winner's bytes, and is
        // refused — and the backup ends up as v1 exactly once,
        // never overwritten by the loser's stale judgment.
        let root = temp_root("pointer-race");
        commit_pointer_impl(&root, br#"{"v":1}"#, true, None).unwrap();
        let expected = sha256_hex(br#"{"v":1}"#);
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
        let mut handles = Vec::new();
        for v in [br#"{"v":2}"#.to_vec(), br#"{"v":3}"#.to_vec()] {
            let r = root.clone();
            let e = expected.clone();
            let b = barrier.clone();
            handles.push(std::thread::spawn(move || {
                b.wait(); // release both racers together
                commit_pointer_impl(&r, &v, true, Some(&e))
            }));
        }
        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let wins = results.iter().filter(|r| r.is_ok()).count();
        let losses = results.iter().filter(|r| r.is_err()).count();
        assert_eq!((wins, losses), (1, 1), "exactly one commit may pass: {results:?}");
        assert_eq!(read_pointer_impl(&root, "previous").unwrap().unwrap(), br#"{"v":1}"#);
        let current = read_pointer_impl(&root, "current").unwrap().unwrap();
        assert!(current == br#"{"v":2}"# || current == br#"{"v":3}"#, "winner's pointer stands");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_store_restore_bundled_writes_the_authoritative_marker() {
        let root = temp_root("restore");
        commit_pointer_impl(&root, br#"{"v":1}"#, true, None).unwrap();
        commit_pointer_impl(&root, br#"{"v":2}"#, true, Some(&sha256_hex(br#"{"v":1}"#))).unwrap();
        restore_bundled_impl(&root).unwrap();
        // The marker is the current pointer; the backup is gone.
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), BUNDLED_MARKER);
        assert!(read_pointer_impl(&root, "previous").unwrap().is_none());
        // Idempotent: restoring again succeeds and changes nothing.
        restore_bundled_impl(&root).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), BUNDLED_MARKER);
        // And the store still chains afterward: a commit assessed
        // against the marker succeeds and replaces it.
        commit_pointer_impl(&root, br#"{"v":3}"#, false, Some(&sha256_hex(BUNDLED_MARKER))).unwrap();
        assert_eq!(read_pointer_impl(&root, "current").unwrap().unwrap(), br#"{"v":3}"#);
        let _ = fs::remove_dir_all(&root);
        // Restore on a pristine store (no pointers at all) works too.
        let root2 = temp_root("restore-empty");
        restore_bundled_impl(&root2).unwrap();
        assert_eq!(read_pointer_impl(&root2, "current").unwrap().unwrap(), BUNDLED_MARKER);
        let _ = fs::remove_dir_all(&root2);
    }

    #[test]
    fn catalog_store_promote_never_overwrites() {
        let root = temp_root("promote");
        ensure_root(&root).unwrap();
        let staging = root.join("staging").join("2026.12.15.1");
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("devices.json"), b"{}").unwrap();
        promote_impl(&root, "2026.12.15.1").unwrap();
        assert!(root.join("snapshots").join("2026.12.15.1").join("devices.json").exists());
        assert_eq!(list_snapshots_impl(&root).unwrap(), vec!["2026.12.15.1".to_string()]);
        // Second promotion of the same release must refuse.
        let staging2 = root.join("staging").join("2026.12.15.1");
        fs::create_dir_all(&staging2).unwrap();
        assert!(promote_impl(&root, "2026.12.15.1").is_err());
        discard_impl(&root, "snapshots", "2026.12.15.1").unwrap();
        assert!(list_snapshots_impl(&root).unwrap().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_store_unified_catalog_file_round_trips() {
        // The unified dataset is a first-class store file: it stages,
        // promotes and reads back under its fixed name, as part of
        // the same per-release directory as the legacy five — while
        // names outside the fixed set stay refused.
        let root = temp_root("unified");
        ensure_root(&root).unwrap();
        let staging = root.join("staging").join("2026.12.15.1");
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("unified-catalog.json"), b"{\"dataset\":{}}").unwrap();
        let bytes = read_file_impl(&root, "staging", "2026.12.15.1", "unified-catalog.json").unwrap();
        assert_eq!(bytes, b"{\"dataset\":{}}");
        assert!(read_file_impl(&root, "staging", "2026.12.15.1", "unified-catalog.json.bak").is_err());
        assert!(read_file_impl(&root, "staging", "2026.12.15.1", "notes.txt").is_err());
        promote_impl(&root, "2026.12.15.1").unwrap();
        let promoted = read_file_impl(&root, "snapshots", "2026.12.15.1", "unified-catalog.json").unwrap();
        assert_eq!(promoted, b"{\"dataset\":{}}");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn catalog_store_symlink_rejected() {
        let root = temp_root("symlink");
        ensure_root(&root).unwrap();
        let outside = temp_root("outside");
        std::os::unix::fs::symlink(&outside, root.join("snapshots").join("2026.12.15.1")).unwrap();
        assert!(read_file_impl(&root, "snapshots", "2026.12.15.1", "devices.json").is_err());
        // Discarding a link removes the link, never its target.
        discard_impl(&root, "snapshots", "2026.12.15.1").unwrap();
        assert!(outside.exists());
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&outside);
    }

    /// One-shot loopback HTTP server: serves `/redir` as a 302 to
    /// `/file` and `/file` as a fixed body. Exercises the redirect
    /// loop and byte cap with a permissive test policy — the real
    /// host policy is unit-tested above (loopback cannot be HTTPS).
    fn serve_once() -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 1024];
                let n = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                if req.contains("/redir") {
                    write!(stream, "HTTP/1.1 302 Found\r\nLocation: /file\r\nContent-Length: 0\r\n\r\n").unwrap();
                } else {
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello").unwrap();
                }
            }
        });
        (port, handle)
    }

    #[tokio::test]
    async fn catalog_store_download_follows_validated_redirect_and_caps() {
        let (port, server) = serve_once();
        let root = temp_root("download");
        ensure_root(&root).unwrap();
        let permissive = |raw: &str| url::Url::parse(raw).map_err(|_| "bad url".to_string());
        let url = format!("http://127.0.0.1:{port}/redir");
        let n = download_with_policy(&root, "2026.12.15.1", "devices.json", &url, 16, &permissive)
            .await
            .unwrap();
        assert_eq!(n, 5);
        let bytes = read_file_impl(&root, "staging", "2026.12.15.1", "devices.json").unwrap();
        assert_eq!(bytes, b"hello");
        drop(server);
        // A cap below the body size refuses the download (fresh
        // one-shot server: the first has exited after two requests).
        let (port2, _server2) = serve_once_caps();
        let url3 = format!("http://127.0.0.1:{port2}/file");
        assert!(download_with_policy(&root, "2026.12.15.1", "devices.json", &url3, 4, &permissive)
            .await
            .is_err());
        let _ = fs::remove_dir_all(&root);
    }

    fn serve_once_caps() -> (u16, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello").unwrap();
        });
        (port, handle)
    }

    /// One-shot loopback server answering a single request with a
    /// canned raw HTTP response — the discovery transport's test
    /// double (the production endpoint is a fixed HTTPS constant
    /// the tests never touch).
    fn serve_canned(response: Vec<u8>) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).unwrap();
            stream.write_all(&response).unwrap();
        });
        port
    }

    fn canned(status_line: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\n\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    #[tokio::test]
    async fn catalog_discovery_returns_status_and_body() {
        let port = serve_canned(canned("200 OK", b"{\"tag_name\":\"catalog-x\"}"));
        let reply = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 1024)
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, b"{\"tag_name\":\"catalog-x\"}");
    }

    /// Two-response loopback server: the first request gets
    /// `first`, the second gets `second` — the fixed-fetch
    /// redirect tests' double (Stage 1: same-origin hops are
    /// followed after validation, so a redirect needs a server
    /// that answers twice).
    fn serve_two(first: Vec<u8>, second: Vec<u8>) -> u16 {
        // Both responses are served on ONE connection: HTTP
        // keep-alive means the client sends the redirect follow-up
        // down the same connection it already holds.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            for response in [first, second] {
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf).unwrap();
                stream.write_all(&response).unwrap();
            }
        });
        port
    }

    #[tokio::test]
    async fn catalog_discovery_cross_origin_redirect_is_a_transport_error() {
        // Stage 1 hop validation: a redirect that leaves the
        // endpoint's origin is refused, never followed.
        let port = serve_canned(
            b"HTTP/1.1 302 Found\r\nLocation: http://example.com/elsewhere\r\nContent-Length: 0\r\n\r\n".to_vec(),
        );
        let result = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 1024).await;
        assert!(result.is_err(), "a cross-origin redirect must be refused");
    }

    #[tokio::test]
    async fn catalog_discovery_same_origin_redirect_is_followed() {
        // A same-origin hop is validated and followed; the final
        // response is the reply.
        let port = serve_two(
            b"HTTP/1.1 302 Found\r\nLocation: /final\r\nContent-Length: 0\r\n\r\n".to_vec(),
            canned("200 OK", b"{\"tag_name\":\"catalog-x\"}"),
        );
        let reply = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 1024)
            .await
            .unwrap();
        assert_eq!(reply.status, 200);
        assert_eq!(reply.body, b"{\"tag_name\":\"catalog-x\"}");
    }

    #[tokio::test]
    async fn catalog_discovery_redirect_loop_is_a_transport_error() {
        // The hop budget is finite: a self-redirect loop exhausts
        // it and fails as a transport error.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..8 {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let mut buf = [0u8; 1024];
                        let _ = stream.read(&mut buf).unwrap();
                        let _ = stream.write_all(
                            b"HTTP/1.1 302 Found\r\nLocation: /latest\r\nContent-Length: 0\r\n\r\n",
                        );
                    }
                    Err(_) => break,
                }
            }
        });
        let result = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 1024).await;
        assert!(result.is_err(), "a redirect loop must exhaust the hop budget");
    }

    #[tokio::test]
    async fn catalog_discovery_oversize_body_is_a_transport_error() {
        let port = serve_canned(canned("200 OK", &vec![b'x'; 300]));
        let result = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 64).await;
        assert!(result.is_err(), "a body over the cap must be refused");
    }

    #[tokio::test]
    async fn catalog_discovery_http_error_status_is_returned_not_raised() {
        // A completed 404 is a reply, not a transport failure: the
        // TypeScript pipeline decides what the status means.
        let port = serve_canned(canned("404 Not Found", b"not found"));
        let reply = discover_latest_impl(&format!("http://127.0.0.1:{port}/latest"), 1024)
            .await
            .unwrap();
        assert_eq!(reply.status, 404);
        assert_eq!(reply.body, b"not found");
    }
}
