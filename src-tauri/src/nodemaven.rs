// NodeMaven account API client (https://api.nodemaven.com/api/v2/base/).
//
// Stage 1 foundation: the API key's life in the OS credential vault,
// and the one call that proves a key works, GET /users/me.
//
// The key contract is WRITE-ONLY. `set_key` stores the key in the OS
// vault (Windows Credential Manager / macOS Keychain / Linux kernel
// keyring, via the keyring crate); no function returns it, or any
// part of it beyond the last-four hint `key_status` reports.
// Authenticated requests are built here, in Rust, with the key read
// straight from the vault — the frontend never holds it and never
// talks to api.nodemaven.com itself. Nothing in this module logs a
// key, a proxy password, or a response body.
//
// Redirects are refused, not followed (`Policy::none` plus an
// explicit 3xx error): a redirect must never carry an authenticated
// request to a host it was not written for. The catalog store's
// discipline (catalog_store.rs), applied to an authenticated call.
//
// Errors are typed (`NmError`) from the NodeMaven OpenAPI error
// schemas — UnifiedErrorResponse `{ error: { code, message,
// retryable, retry_after } }`, ErrorResponse `{ detail }`,
// InternalErrorResponse `{ error }`, BadRequestErrorResponse
// `{ errors }` — with a generic fallback that never echoes a
// response body, because bodies can carry credentials.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::time::Duration;

const BASE: &str = "https://api.nodemaven.com/api/v2/base";
const VAULT_SERVICE: &str = "nexora-browser-nodemaven";
const VAULT_USER: &str = "api-key";
/// What stands in for a proxy password in anything returned to JS:
/// a fixed mask, so not even its length is given away.
const PASSWORD_MASK: &str = "••••••••";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NmErrorKind {
    NoKey,
    InvalidKey,
    InvalidInput,
    Api,
    Http,
    Redirect,
    Transport,
    Vault,
    Parse,
}

/// The one error shape every `nm_*` command rejects with.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NmError {
    pub kind: NmErrorKind,
    pub status: Option<u16>,
    pub code: Option<String>,
    pub message: String,
    pub retryable: bool,
    pub retry_after: Option<i64>,
}

impl NmError {
    fn new(kind: NmErrorKind, message: impl Into<String>) -> Self {
        NmError {
            kind,
            status: None,
            code: None,
            message: message.into(),
            retryable: false,
            retry_after: None,
        }
    }
}

// ---- The vault ----

/// One handle on the vault entry that holds the key. The platform
/// store persists by (service, user), so separate handles in
/// separate calls see the same secret; the entry itself is the
/// only place the key ever rests.
struct Vault {
    entry: keyring::Entry,
}

impl Vault {
    fn open() -> Result<Self, NmError> {
        keyring::Entry::new(VAULT_SERVICE, VAULT_USER)
            .map(|entry| Vault { entry })
            .map_err(vault_err)
    }

    fn store(&self, key: &str) -> Result<(), NmError> {
        self.entry.set_password(key).map_err(vault_err)
    }

    fn read(&self) -> Result<Option<String>, NmError> {
        match self.entry.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(vault_err(e)),
        }
    }

    fn clear(&self) -> Result<(), NmError> {
        match self.entry.delete_credential() {
            Ok(()) => Ok(()),
            // Deleting a key that is not there is the state the
            // caller asked for, not a failure.
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(vault_err(e)),
        }
    }
}

/// The keyring error text names the store operation; it never
/// contains the secret itself.
fn vault_err(e: keyring::Error) -> NmError {
    NmError::new(NmErrorKind::Vault, format!("credential vault: {e}"))
}

// ---- The key lifecycle (write-only) ----

pub fn set_key(key: &str) -> Result<(), NmError> {
    let key = key.trim();
    if key.is_empty() {
        return Err(NmError::new(NmErrorKind::InvalidInput, "the API key is empty"));
    }
    Vault::open()?.store(key)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub present: bool,
    /// Masked hint (last four characters), for showing which key is
    /// stored. Never more of the key than that.
    pub hint: Option<String>,
}

pub fn key_status() -> Result<KeyStatus, NmError> {
    match Vault::open()?.read()? {
        Some(key) => Ok(KeyStatus {
            present: true,
            hint: Some(masked_hint(&key)),
        }),
        None => Ok(KeyStatus {
            present: false,
            hint: None,
        }),
    }
}

pub fn delete_key() -> Result<(), NmError> {
    Vault::open()?.clear()
}

fn load_key() -> Result<String, NmError> {
    Vault::open()?
        .read()?
        .filter(|k| !k.is_empty())
        .ok_or_else(|| NmError::new(NmErrorKind::NoKey, "no NodeMaven API key is stored"))
}

fn masked_hint(key: &str) -> String {
    let tail: Vec<char> = key.chars().rev().take(4).collect();
    if tail.len() < 4 {
        return "••••".to_string();
    }
    let tail: String = tail.into_iter().rev().collect();
    format!("••••{tail}")
}

// ---- Authenticated requests ----

/// The documented auth shape: the `x-api-key` prefix is part of the
/// Authorization header's VALUE (not Bearer, not an X-API-Key header).
fn auth_header_value(key: &str) -> String {
    format!("x-api-key {key}")
}

async fn get_json(base: &str, key: &str, path: &str) -> Result<Value, NmError> {
    request_with(base, key, "GET", path, None, None).await
}

/// The generic authenticated transport for the Stage 2 panels. The
/// frontend names an operation; the key is loaded here and never
/// crosses back. Only the 44 in-scope operations are routable:
/// checkout, the purchasable catalog and the Scraping Browser
/// eligibility check are refused before a request is built.
pub async fn request(
    method: &str,
    path: &str,
    query: Option<Map<String, Value>>,
    body: Option<Value>,
) -> Result<Value, NmError> {
    let key = load_key()?;
    request_with(BASE, &key, method, path, query, body).await
}

fn validate_route(method: &str, path: &str) -> Result<reqwest::Method, NmError> {
    let method = match method {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        _ => {
            return Err(NmError::new(
                NmErrorKind::InvalidInput,
                "unsupported NodeMaven request method",
            ))
        }
    };
    if !path.starts_with('/')
        || path.contains('?')
        || path.contains('#')
        || path.contains("..")
        || path.contains('\\')
    {
        return Err(NmError::new(
            NmErrorKind::InvalidInput,
            "invalid NodeMaven request path",
        ));
    }
    let seg: Vec<&str> = path.split('/').collect();
    let one_id = |prefix: &[&str]| {
        seg.len() == prefix.len() + 1
            && seg[..prefix.len()] == *prefix
            && !seg[prefix.len()].is_empty()
    };
    let allowed = match (method.as_str(), path) {
        ("GET", "/account/") | ("GET", "/account/balance/") | ("GET", "/users/me") => true,
        ("GET", "/api-keys") | ("POST", "/api-keys") | ("POST", "/api-keys/revoke-all") => true,
        ("GET", "/locations/all-doc/")
        | ("GET", "/locations/countries/")
        | ("GET", "/locations/regions/")
        | ("GET", "/locations/cities/")
        | ("GET", "/locations/isps/")
        | ("GET", "/locations/isps/regions/")
        | ("GET", "/locations/isps/cities/")
        | ("GET", "/locations/zipcodes/")
        | ("GET", "/locations/zipcodes/regions/")
        | ("GET", "/locations/zipcodes/cities/") => true,
        ("GET", "/statistics/data/")
        | ("GET", "/statistics/requests/")
        | ("GET", "/statistics/domains/") => true,
        ("GET", "/sub-users/")
        | ("POST", "/sub-users/")
        | ("PUT", "/sub-users/")
        | ("DELETE", "/sub-users/")
        | ("POST", "/sub-users/reset/usage") => true,
        ("GET", "/whitelist/ips") | ("POST", "/whitelist/ip/upsert") => true,
        ("GET", "/webhooks")
        | ("POST", "/webhooks")
        | ("GET", "/webhooks/event-types") => true,
        ("GET", "/proxy-capabilities/") | ("POST", "/proxy-checks/location") => true,
        ("GET", "/notifications/") => true,
        ("POST", "/llm/submit/") | ("GET", "/llm/balance/") => true,
        _ => {
            (method == reqwest::Method::GET || method == reqwest::Method::DELETE)
                && one_id(&["", "api-keys"])
                || method == reqwest::Method::GET && one_id(&["", "whitelist", "ip"])
                || method == reqwest::Method::DELETE && one_id(&["", "whitelist", "ip"])
                || (method == reqwest::Method::GET
                    || method == reqwest::Method::PUT
                    || method == reqwest::Method::DELETE)
                    && one_id(&["", "webhooks"])
                || method == reqwest::Method::POST
                    && seg.len() == 4
                    && seg[1] == "webhooks"
                    && !seg[2].is_empty()
                    && seg[3] == "rotate-secret"
                || method == reqwest::Method::DELETE && one_id(&["", "notifications"])
                || method == reqwest::Method::GET
                    && seg.len() == 5
                    && seg[1] == "llm"
                    && seg[2] == "results"
                    && !seg[3].is_empty()
                    && seg[4].is_empty()
        }
    };
    if !allowed {
        return Err(NmError::new(
            NmErrorKind::InvalidInput,
            "the NodeMaven operation is outside the approved scope",
        ));
    }
    Ok(method)
}

fn query_pairs(query: Option<Map<String, Value>>) -> Result<Vec<(String, String)>, NmError> {
    let mut out = Vec::new();
    for (name, value) in query.unwrap_or_default() {
        match value {
            Value::Null => {}
            Value::String(v) => out.push((name, v)),
            Value::Bool(v) => out.push((name, v.to_string())),
            Value::Number(v) => out.push((name, v.to_string())),
            _ => {
                return Err(NmError::new(
                    NmErrorKind::InvalidInput,
                    "NodeMaven query values must be text, numbers or booleans",
                ))
            }
        }
    }
    Ok(out)
}

/// Proxy passwords are facts the account panels may acknowledge but
/// never need in clear text. They are masked here, before the value
/// crosses to JS, wherever the API nests them. Webhook and sub-key
/// secrets are deliberately untouched: those have their own
/// show-once flows in the UI.
fn mask_proxy_passwords(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (name, item) in map.iter_mut() {
                if name == "proxy_password" {
                    if item.as_str().is_some_and(|s| !s.is_empty()) {
                        *item = Value::String(PASSWORD_MASK.to_string());
                    }
                } else {
                    mask_proxy_passwords(item);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(mask_proxy_passwords),
        _ => {}
    }
}

async fn request_with(
    base: &str,
    key: &str,
    method: &str,
    path: &str,
    query: Option<Map<String, Value>>,
    body: Option<Value>,
) -> Result<Value, NmError> {
    let method_label = method.to_string();
    let method = validate_route(method, path)?;
    let query = query_pairs(query)?;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| {
            NmError::new(
                NmErrorKind::Transport,
                format!("could not build the request client: {e}"),
            )
        })?;
    let mut req = client
        .request(method, format!("{base}{path}"))
        .header(reqwest::header::AUTHORIZATION, auth_header_value(key))
        .header(reqwest::header::ACCEPT, "application/json")
        .query(&query);
    if let Some(body) = body {
        req = req.json(&body);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| NmError::new(NmErrorKind::Transport, format!("could not reach NodeMaven: {e}")))?;
    let status = resp.status();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.split(';').next().unwrap_or(s).trim().to_string());
    if status.is_redirection() {
        log_response_shape(&method_label, path, status.as_u16(), content_type.as_deref(), None);
        let mut err = NmError::new(
            NmErrorKind::Redirect,
            "NodeMaven answered with a redirect, which authenticated requests never follow",
        );
        err.status = Some(status.as_u16());
        return Err(err);
    }
    let text = resp.text().await.unwrap_or_default();
    log_response_shape(&method_label, path, status.as_u16(), content_type.as_deref(), Some(&text));
    if !status.is_success() {
        return Err(map_error_response(status.as_u16(), &text));
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    let mut value: Value = serde_json::from_str(&text).map_err(|_| {
        NmError::new(
            NmErrorKind::Parse,
            "NodeMaven answered with a body that is not valid JSON",
        )
    })?;
    mask_proxy_passwords(&mut value);
    Ok(value)
}

// ---- DIAGNOSTIC BUILD ONLY: response-shape logging ----
//
// This build exists to identify which real NodeMaven response shape
// crashes the section's render. It appends one line per answered
// request to `nodemaven-shapes.log` in the app's config dir. A line
// carries only the route pattern (identifier segments replaced by
// `{id}`), the HTTP status, the content type, the body's top-level
// JSON type and — for objects — its top-level key NAMES, sorted. For
// `/account/` it additionally records whether `subscription` and
// `restrictions` are missing, null, or their actual JSON kind. It
// never records a value: no key material, no usernames, no addresses,
// no response content of any kind. Best-effort throughout: every
// failure is ignored and the request path is unaffected. The file is
// never transmitted anywhere; it leaves the machine only if the
// owner sends it.

/// The route with every non-literal segment replaced by `{id}`, so
/// no account identifier (a sub-user id, a key id, a notification id)
/// can appear in the log.
fn route_pattern(path: &str) -> String {
    const LITERALS: &[&str] = &[
        "account", "all-doc", "api-keys", "balance", "cities", "countries", "data", "domains",
        "event-types", "ip", "isps", "llm", "location", "locations", "me", "notifications",
        "proxy-capabilities", "proxy-checks", "regions", "requests", "reset", "results",
        "revoke-all", "rotate-secret", "statistics", "sub-users", "submit", "upsert", "usage",
        "users", "webhooks", "whitelist",
    ];
    path.split('/')
        .map(|seg| {
            if seg.is_empty() || LITERALS.contains(&seg) {
                seg.to_string()
            } else {
                "{id}".to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The top-level JSON kind of a value, plus its sorted key names
/// when it is an object.
fn shape_of(value: &Value) -> (&'static str, Vec<String>) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            ("object", keys)
        }
        Value::Array(_) => ("array", Vec::new()),
        Value::String(_) => ("string", Vec::new()),
        Value::Number(_) => ("number", Vec::new()),
        Value::Bool(_) => ("bool", Vec::new()),
        Value::Null => ("null", Vec::new()),
    }
}

/// One field's presence and kind, without its value: "missing",
/// "null", "object", "array", or "other:<kind>".
fn field_shape(map: &Map<String, Value>, name: &str) -> String {
    match map.get(name) {
        None => "missing".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Object(_)) => "object".to_string(),
        Some(Value::Array(_)) => "array".to_string(),
        Some(other) => format!("other:{}", shape_of(other).0),
    }
}

fn log_response_shape(
    method: &str,
    path: &str,
    status: u16,
    content_type: Option<&str>,
    body: Option<&str>,
) {
    let (ty, keys, account_extra) = match body {
        None => ("redirect", Vec::new(), String::new()),
        Some(text) if text.trim().is_empty() => ("empty", Vec::new(), String::new()),
        Some(text) => match serde_json::from_str::<Value>(text) {
            Ok(value) => {
                let (ty, keys) = shape_of(&value);
                let extra = if path == "/account/" {
                    match &value {
                        Value::Object(map) => format!(
                            " subscription={} restrictions={}",
                            field_shape(map, "subscription"),
                            field_shape(map, "restrictions")
                        ),
                        _ => String::new(),
                    }
                } else {
                    String::new()
                };
                (ty, keys, extra)
            }
            Err(_) => ("non-json", Vec::new(), String::new()),
        },
    };
    let keys_part = if keys.is_empty() { "-".to_string() } else { keys.join(",") };
    let line = format!(
        "{} {} status={} content_type={} type={} keys={}{}\n",
        method,
        route_pattern(path),
        status,
        content_type.unwrap_or("-"),
        ty,
        keys_part,
        account_extra
    );
    let Some(dir) = dirs::config_dir().map(|d| d.join("nexora-browser")) else { return };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("nodemaven-shapes.log"))
    {
        use std::io::Write as _;
        let _ = f.write_all(line.as_bytes());
    }
}

/// Maps an error response onto the typed error, per the OpenAPI
/// error schemas. The fallback message names only the status: the
/// raw body is never carried into an error, whatever it held.
fn map_error_response(status: u16, body: &str) -> NmError {
    let mut err = NmError::new(NmErrorKind::Http, format!("NodeMaven answered HTTP {status}"));
    err.status = Some(status);
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    if let Some(v) = parsed {
        // UnifiedErrorResponse: { error: { code, message, retryable, retry_after } }
        if let Some(e) = v.get("error").filter(|e| e.is_object()) {
            err.kind = NmErrorKind::Api;
            if let Some(m) = e.get("message").and_then(|m| m.as_str()).filter(|s| !s.is_empty()) {
                err.message = m.to_string();
            }
            err.code = e.get("code").and_then(|c| c.as_str()).map(str::to_string);
            err.retryable = e.get("retryable").and_then(|r| r.as_bool()).unwrap_or(false);
            err.retry_after = e.get("retry_after").and_then(|r| r.as_i64());
        // ErrorResponse: { detail }
        } else if let Some(d) = v.get("detail").and_then(|d| d.as_str()).filter(|s| !s.is_empty()) {
            err.kind = NmErrorKind::Api;
            err.message = d.to_string();
        // InternalErrorResponse: { error: "..." }
        } else if let Some(e) = v.get("error").and_then(|e| e.as_str()).filter(|s| !s.is_empty()) {
            err.kind = NmErrorKind::Api;
            err.message = e.to_string();
        // BadRequestErrorResponse: { errors: { field: ... } } — the
        // first field is named; its messages are not echoed.
        } else if let Some(errors) = v.get("errors").and_then(|e| e.as_object()) {
            err.kind = NmErrorKind::Api;
            if let Some(field) = errors.keys().next() {
                err.message = format!("the request was rejected: {field} is invalid");
            }
        }
    }
    // The /users/me documentation states it plainly: a 403 means the
    // key did not authorise the request. A 401 says the same, and
    // the unified codes name it outright.
    if status == 401
        || status == 403
        || matches!(err.code.as_deref(), Some("invalid_api_key") | Some("authentication_required"))
    {
        err.kind = NmErrorKind::InvalidKey;
    }
    err
}

// ---- GET /users/me ----

/// The documented `UsersRetrieveResponse`. The proxy password is in
/// here in clear text — it is masked in `parse_users_me` before
/// anything is built for the frontend, and never logged.
#[derive(Debug, Deserialize)]
struct UsersMe {
    proxy_username: String,
    proxy_password: String,
    email: String,
    /// Traffic left, in bytes.
    data: i64,
    subscription_status: String,
    /// A string, not a bool ("true"/"false" as the API sends them).
    is_traffic_frozen: String,
}

/// The account facts `nm_validate_key` returns: everything the
/// frontend may see, with the proxy password already masked.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NmAccount {
    pub email: String,
    pub proxy_username: String,
    pub proxy_password_masked: String,
    pub has_proxy_password: bool,
    pub traffic_left_bytes: i64,
    pub subscription_status: String,
    pub traffic_frozen: bool,
}

fn mask_secret(secret: &str) -> String {
    if secret.is_empty() {
        String::new()
    } else {
        PASSWORD_MASK.to_string()
    }
}

fn parse_frozen(raw: &str) -> bool {
    matches!(raw.trim().to_ascii_lowercase().as_str(), "true" | "1" | "yes")
}

fn parse_users_me(v: &Value) -> Result<NmAccount, NmError> {
    let me: UsersMe = serde_json::from_value(v.clone()).map_err(|_| {
        NmError::new(
            NmErrorKind::Parse,
            "the /users/me answer did not match its documented shape",
        )
    })?;
    Ok(NmAccount {
        email: me.email,
        proxy_username: me.proxy_username,
        proxy_password_masked: mask_secret(&me.proxy_password),
        has_proxy_password: !me.proxy_password.is_empty(),
        traffic_left_bytes: me.data,
        subscription_status: me.subscription_status,
        traffic_frozen: parse_frozen(&me.is_traffic_frozen),
    })
}

/// Checks the stored key against GET /users/me and returns the
/// account it belongs to, masked as documented above.
pub async fn validate_key() -> Result<NmAccount, NmError> {
    let key = load_key()?;
    validate_with(BASE, &key).await
}

async fn validate_with(base: &str, key: &str) -> Result<NmAccount, NmError> {
    let v = get_json(base, key, "/users/me").await?;
    parse_users_me(&v)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    const TEST_KEY: &str = "nm-test-key-1234567890";
    const PROXY_PASSWORD: &str = "Pr0xySecret!42";

    fn me_json() -> String {
        format!(
            "{{\"proxy_username\":\"owner_example_com\",\"proxy_password\":\"{PROXY_PASSWORD}\",\
             \"email\":\"owner@example.com\",\"data\":5368709120,\
             \"subscription_status\":\"active\",\"is_traffic_frozen\":\"false\"}}"
        )
    }

    #[test]
    fn auth_header_is_the_documented_shape() {
        assert_eq!(auth_header_value("KEY"), "x-api-key KEY");
        assert_eq!(auth_header_value(TEST_KEY), format!("x-api-key {TEST_KEY}"));
    }

    #[test]
    fn hint_shows_only_the_last_four() {
        assert_eq!(masked_hint(TEST_KEY), "••••7890");
        assert_eq!(masked_hint("ab"), "••••");
        assert!(!masked_hint(TEST_KEY).contains("test-key"));
    }

    #[test]
    fn secret_mask_is_fixed_and_empty_stays_empty() {
        assert_eq!(mask_secret(PROXY_PASSWORD), PASSWORD_MASK);
        assert_eq!(mask_secret("x"), PASSWORD_MASK);
        assert_eq!(mask_secret(""), "");
    }

    #[test]
    fn vault_round_trip_on_the_mock_store() {
        // keyring's in-memory store, so the test touches no real
        // vault. Its persistence is per-entry, so one handle is
        // held across the round trip; cross-call persistence is the
        // platform store's own documented behaviour.
        keyring::set_default_credential_builder(keyring::mock::default_credential_builder());
        let vault = Vault::open().unwrap();
        assert_eq!(vault.read().unwrap(), None);
        vault.store(TEST_KEY).unwrap();
        assert_eq!(vault.read().unwrap(), Some(TEST_KEY.to_string()));
        vault.clear().unwrap();
        assert_eq!(vault.read().unwrap(), None);
        // Clearing an absent key is success, not an error.
        vault.clear().unwrap();
    }

    #[test]
    fn an_empty_key_is_refused_before_the_vault() {
        assert_eq!(set_key("   ").unwrap_err().kind, NmErrorKind::InvalidInput);
        assert_eq!(set_key("").unwrap_err().kind, NmErrorKind::InvalidInput);
    }

    #[test]
    fn users_me_parses_and_the_password_never_survives() {
        let v: Value = serde_json::from_str(&me_json()).unwrap();
        let account = parse_users_me(&v).unwrap();
        assert_eq!(account.email, "owner@example.com");
        assert_eq!(account.proxy_username, "owner_example_com");
        assert_eq!(account.traffic_left_bytes, 5368709120);
        assert_eq!(account.subscription_status, "active");
        assert!(!account.traffic_frozen);
        assert!(account.has_proxy_password);
        assert_eq!(account.proxy_password_masked, PASSWORD_MASK);
        let shown = serde_json::to_string(&account).unwrap();
        assert!(
            !shown.contains(PROXY_PASSWORD),
            "the clear-text proxy password must not appear in what the frontend receives"
        );
    }

    #[test]
    fn users_me_frozen_flag_and_missing_fields() {
        let mut v: Value = serde_json::from_str(&me_json()).unwrap();
        v["is_traffic_frozen"] = Value::String("true".into());
        assert!(parse_users_me(&v).unwrap().traffic_frozen);
        v.as_object_mut().unwrap().remove("proxy_password");
        assert_eq!(parse_users_me(&v).unwrap_err().kind, NmErrorKind::Parse);
    }

    #[test]
    fn unified_error_maps_with_code_and_retry() {
        let body = "{\"error\":{\"code\":\"rate_limited\",\"message\":\"Too many requests\",\"retryable\":true,\"retry_after\":30}}";
        let err = map_error_response(429, body);
        assert_eq!(err.kind, NmErrorKind::Api);
        assert_eq!(err.status, Some(429));
        assert_eq!(err.code.as_deref(), Some("rate_limited"));
        assert_eq!(err.message, "Too many requests");
        assert!(err.retryable);
        assert_eq!(err.retry_after, Some(30));
    }

    #[test]
    fn unified_invalid_key_code_names_the_kind() {
        let body = "{\"error\":{\"code\":\"invalid_api_key\",\"message\":\"Invalid API key\",\"retryable\":false}}";
        let err = map_error_response(401, body);
        assert_eq!(err.kind, NmErrorKind::InvalidKey);
        assert_eq!(err.code.as_deref(), Some("invalid_api_key"));
    }

    #[test]
    fn detail_error_maps_and_403_means_the_key() {
        let err = map_error_response(403, "{\"detail\":\"You do not have permission to access this object.\"}");
        assert_eq!(err.kind, NmErrorKind::InvalidKey);
        assert_eq!(err.message, "You do not have permission to access this object.");
    }

    #[test]
    fn internal_error_string_maps() {
        let err = map_error_response(500, "{\"error\":\"something broke\"}");
        assert_eq!(err.kind, NmErrorKind::Api);
        assert_eq!(err.message, "something broke");
    }

    #[test]
    fn field_errors_name_the_field_only() {
        let err = map_error_response(400, "{\"errors\":{\"questions\":[\"This field is required.\"]}}");
        assert_eq!(err.kind, NmErrorKind::Api);
        assert!(err.message.contains("questions"));
        assert!(!err.message.contains("This field is required"));
    }

    #[test]
    fn malformed_error_bodies_fall_back_without_echoing() {
        let err = map_error_response(502, "<html>upstream proxy error page</html>");
        assert_eq!(err.kind, NmErrorKind::Http);
        assert_eq!(err.message, "NodeMaven answered HTTP 502");
        assert!(!err.message.contains("upstream"));
        let err = map_error_response(500, "");
        assert_eq!(err.kind, NmErrorKind::Http);
        assert_eq!(err.message, "NodeMaven answered HTTP 500");
    }

    #[test]
    fn generic_routes_cover_only_the_approved_scope() {
        for (method, path) in [
            ("GET", "/account/"),
            ("POST", "/api-keys"),
            ("GET", "/locations/isps/cities/"),
            ("DELETE", "/sub-users/"),
            ("POST", "/whitelist/ip/upsert"),
            ("PUT", "/webhooks/00000000-0000-0000-0000-000000000000"),
            ("POST", "/webhooks/abc/rotate-secret"),
            ("DELETE", "/notifications/abc"),
            ("GET", "/llm/results/abc/"),
        ] {
            assert!(validate_route(method, path).is_ok(), "{method} {path}");
        }
        for (method, path) in [
            ("GET", "/products"),
            ("POST", "/checkout-sessions"),
            ("GET", "/browser/eligibility/"),
            ("PATCH", "/sub-users/"),
            ("GET", "https://example.invalid/users/me"),
            ("GET", "/users/me?key=secret"),
        ] {
            assert_eq!(
                validate_route(method, path).unwrap_err().kind,
                NmErrorKind::InvalidInput,
                "{method} {path}"
            );
        }
    }

    #[test]
    fn generic_query_values_are_scalar_only() {
        let mut q = Map::new();
        q.insert("limit".into(), Value::from(50));
        q.insert("ipv4_only".into(), Value::Bool(true));
        q.insert("name".into(), Value::String("us".into()));
        q.insert("empty".into(), Value::Null);
        let pairs = query_pairs(Some(q)).unwrap();
        assert!(pairs.contains(&("limit".into(), "50".into())));
        assert!(pairs.contains(&("ipv4_only".into(), "true".into())));
        assert!(!pairs.iter().any(|(k, _)| k == "empty"));
        let mut bad = Map::new();
        bad.insert("x".into(), Value::Array(vec![]));
        assert_eq!(query_pairs(Some(bad)).unwrap_err().kind, NmErrorKind::InvalidInput);
    }

    #[test]
    fn generic_responses_mask_proxy_passwords_at_any_depth() {
        let mut v: Value = serde_json::from_str(
            "{\"payload\":{\"proxy_password\":\"Pr0xySecret!42\"},\"secret\":\"keep-me\"}",
        )
        .unwrap();
        mask_proxy_passwords(&mut v);
        let shown = serde_json::to_string(&v).unwrap();
        assert!(!shown.contains(PROXY_PASSWORD));
        assert!(shown.contains(PASSWORD_MASK));
        assert!(shown.contains("keep-me"), "show-once secrets are not proxy passwords");
    }

    // ---- Over the wire, against a canned local server ----

    fn serve_canned(response: Vec<u8>) -> (u16, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let _ = tx.send(String::from_utf8_lossy(&buf[..n]).to_string());
            stream.write_all(&response).unwrap();
        });
        (port, rx)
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

    fn base(port: u16) -> String {
        format!("http://127.0.0.1:{port}")
    }

    #[tokio::test]
    async fn validate_sends_the_auth_header_and_parses_the_account() {
        let (port, rx) = serve_canned(canned("200 OK", me_json().as_bytes()));
        let account = validate_with(&base(port), TEST_KEY).await.unwrap();
        assert_eq!(account.email, "owner@example.com");
        assert_eq!(account.proxy_password_masked, PASSWORD_MASK);
        let request = rx.recv().unwrap();
        assert!(request.starts_with("GET /users/me "), "request line: {request}");
        assert!(
            request
                .to_ascii_lowercase()
                .contains(&format!("authorization: x-api-key {TEST_KEY}")),
            "the auth header must be sent in its documented shape: {request}"
        );
    }

    #[tokio::test]
    async fn validate_refuses_a_redirect() {
        let response = b"HTTP/1.1 302 Found\r\nLocation: https://example.invalid/elsewhere\r\nContent-Length: 0\r\n\r\n".to_vec();
        let (port, _rx) = serve_canned(response);
        let err = validate_with(&base(port), TEST_KEY).await.unwrap_err();
        assert_eq!(err.kind, NmErrorKind::Redirect);
        assert_eq!(err.status, Some(302));
    }

    #[tokio::test]
    async fn validate_maps_403_to_invalid_key() {
        let (port, _rx) = serve_canned(canned(
            "403 Forbidden",
            b"{\"detail\":\"You do not have permission to access this object.\"}",
        ));
        let err = validate_with(&base(port), TEST_KEY).await.unwrap_err();
        assert_eq!(err.kind, NmErrorKind::InvalidKey);
        assert_eq!(err.status, Some(403));
    }

    #[tokio::test]
    async fn validate_maps_a_malformed_success_body_to_a_parse_error() {
        let (port, _rx) = serve_canned(canned("200 OK", b"this is not json"));
        let err = validate_with(&base(port), TEST_KEY).await.unwrap_err();
        assert_eq!(err.kind, NmErrorKind::Parse);
    }

    #[tokio::test]
    async fn generic_request_posts_json_and_masks_the_response() {
        let body = format!(
            "{{\"success\":true,\"payload\":{{\"proxy_password\":\"{PROXY_PASSWORD}\"}}}}"
        );
        let (port, rx) = serve_canned(canned("200 OK", body.as_bytes()));
        let mut q = Map::new();
        q.insert("id".into(), Value::String("abc".into()));
        let out = request_with(
            &base(port),
            TEST_KEY,
            "DELETE",
            "/sub-users/",
            Some(q),
            None,
        )
        .await
        .unwrap();
        assert!(!serde_json::to_string(&out).unwrap().contains(PROXY_PASSWORD));
        let request = rx.recv().unwrap();
        assert!(request.starts_with("DELETE /sub-users/?id=abc "), "request: {request}");
        assert!(request
            .to_ascii_lowercase()
            .contains(&format!("authorization: x-api-key {TEST_KEY}")));
    }

    #[tokio::test]
    async fn generic_request_rejects_out_of_scope_paths_before_the_wire() {
        let err = request_with(&base(9), TEST_KEY, "GET", "/products", None, None)
            .await
            .unwrap_err();
        assert_eq!(err.kind, NmErrorKind::InvalidInput);
    }
}
