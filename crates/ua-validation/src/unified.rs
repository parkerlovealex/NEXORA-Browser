//! Unified generation engine — the Rust mirror of the TypeScript
//! unifiedEngine.ts (v2.3.0 Stage 2B), plus the Stage 2C
//! materialization resolution, for the profile-write boundary
//! (Stage 2C). The write boundary re-derives a catalog selection's
//! UA from the ACTIVE verified snapshot; on a unified snapshot the
//! desktop derivation is this engine's, rule for rule and error
//! string for error string with the TypeScript original, so a UA
//! the frontend generated from a verified unified template
//! re-derives byte-identically here — and anything else fails
//! closed with the same diagnostic.
//!
//! The ordered token sequence recorded on each verified unified
//! template is the single source of truth: assembly is mechanical
//! per segment (literal, platform, token), versions resolve only
//! through the bindings each segment declares (a frozen literal,
//! the browser version, the engine version, or a shared version
//! group), and browser and engine versions are never interchanged.
//! Verified-only enforcement lives here exactly as in TypeScript:
//! candidates never generate, deferred records are inaccessible,
//! exclusions are prohibited, unknown classifications fail closed.
//!
//! Materialization (Stage 2C): a profile selection carries only a
//! browser version. When a template's declared bindings require an
//! engine version, the one engine version the catalog supplies for
//! that template is the pairing its own record carries (the
//! recorded fixture pair its version mapping's coupling declares);
//! a browser version without a recorded pairing fails closed. An
//! engine version is never inferred from the browser version,
//! never borrowed from another record, and never hardcoded.

use serde_json::Value;

fn is_obj(v: &Value) -> bool {
    v.is_object()
}

fn non_empty_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn field<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.get(key)
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn section<'a>(unified: &'a Value, key: &str) -> Option<&'a Vec<Value>> {
    unified
        .get("sections")
        .and_then(|s| s.get(key))
        .and_then(Value::as_array)
}

fn find_by_id<'a>(unified: &'a Value, section_key: &str, id: &str) -> Option<&'a Value> {
    section(unified, section_key)?
        .iter()
        .find(|e| is_obj(e) && str_field(e, "id") == Some(id))
}

fn template<'a>(unified: &'a Value, id: &str) -> Option<&'a Value> {
    find_by_id(unified, "ua_templates", id)
}

fn version_mapping<'a>(unified: &'a Value, template_id: &str) -> Option<&'a Value> {
    section(unified, "version_mappings")?
        .iter()
        .find(|e| is_obj(e) && str_field(e, "template_id") == Some(template_id))
}

fn token_sequence<'a>(unified: &'a Value, template_id: &str) -> Option<&'a Vec<Value>> {
    template(unified, template_id)?
        .get("token_sequence")
        .and_then(Value::as_array)
}

/// One template's classification, exactly as the facade records
/// it: a ua_templates entry is verified (scope_status "active") or
/// deferred ("deferred"); a candidate_examples entry is a
/// candidate; anything else is unclassified (None).
fn classification(unified: &Value, id: &str) -> Option<&'static str> {
    if let Some(t) = template(unified, id) {
        return match str_field(t, "scope_status") {
            Some("deferred") => Some("deferred"),
            Some("active") => Some("verified"),
            _ => None,
        };
    }
    if find_by_id(unified, "candidate_examples", id).is_some() {
        return Some("candidate");
    }
    None
}

/// Whether the catalog records an exclusion for this exact record
/// id, or for the (os, browser) combination.
fn exclusion_for<'a>(
    unified: &'a Value,
    id: Option<&str>,
    combo: Option<(&str, &str)>,
) -> Option<&'a Value> {
    let exclusions = section(unified, "exclusions")?;
    for e in exclusions {
        if !is_obj(e) {
            continue;
        }
        if let Some(want) = id {
            if str_field(e, "id") == Some(want) {
                return Some(e);
            }
        }
        if let Some((os_id, browser_id)) = combo {
            if str_field(e, "exclusion_kind") == Some("combination")
                && str_field(e, "os_id") == Some(os_id)
                && str_field(e, "browser_slug") == Some(browser_id)
            {
                return Some(e);
            }
        }
    }
    None
}

/// Render a version value in a segment's recorded format; None
/// when the value cannot be rendered in that format.
fn format_version(format: &str, value: &str) -> Option<String> {
    match format {
        "full" | "frozen-literal" => Some(value.to_string()),
        "major-minor" => {
            let parts: Vec<&str> = value.split('.').collect();
            if parts[0].is_empty() || !parts[0].bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            if parts.len() >= 2 {
                Some(format!("{}.{}", parts[0], parts[1]))
            } else {
                Some(value.to_string())
            }
        }
        "reduced-major" => {
            let major = value.split('.').next().unwrap_or("");
            if major.is_empty() || !major.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            Some(format!("{major}.0.0.0"))
        }
        _ => None,
    }
}

/// Render an OS version token in a platform token's recorded
/// format. Recorded tokens are fixed points of their formats.
fn format_os_version_token(format: &str, value: &str) -> String {
    match format {
        "nt-version" => {
            if !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) {
                format!("{value}.0")
            } else {
                value.to_string()
            }
        }
        "underscore" => value.replace('.', "_"),
        "dotted" => value.replace('_', "."),
        _ => value.to_string(),
    }
}

const OS_TOKEN_PLACEHOLDER: &str = "{os_version_token}";

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UnifiedInputs {
    pub browser_version: Option<String>,
    pub engine_version: Option<String>,
    pub os_version_token: Option<String>,
}

struct EngineContext<'a> {
    unified: &'a Value,
    template: &'a Value,
    mapping: &'a Value,
    inputs: &'a UnifiedInputs,
}

fn seg_id(segment: &Value) -> &str {
    str_field(segment, "segment_id").unwrap_or("")
}

/// The OS version token for this generation: the caller's override
/// when given, else the template's recorded UA OS version token.
fn os_version_token(ctx: &EngineContext) -> Option<String> {
    if let Some(v) = ctx.inputs.os_version_token.as_deref().filter(|s| !s.is_empty()) {
        return Some(v.to_string());
    }
    non_empty_str(field(ctx.template, "ua_os_version_token")).map(str::to_string)
}

fn render_platform_segment(ctx: &EngineContext, segment: &Value) -> Result<String, String> {
    let template_id = str_field(ctx.template, "id").unwrap_or("");
    let pt_id = non_empty_str(field(segment, "platform_token_id"))
        .or_else(|| non_empty_str(field(ctx.template, "platform_token_id")));
    let pt_id = match pt_id {
        Some(id) => id,
        None => {
            return Err(format!(
                "template \"{template_id}\" segment {} names no platform token",
                seg_id(segment)
            ))
        }
    };
    let platform_token = find_by_id(ctx.unified, "platform_tokens", pt_id);
    let text = platform_token.and_then(|pt| non_empty_str(field(pt, "token_text")));
    let text = match text {
        Some(t) => t,
        None => {
            return Err(format!(
                "template \"{template_id}\" names platform token \"{pt_id}\", which the catalog does not record"
            ))
        }
    };
    if !text.contains(OS_TOKEN_PLACEHOLDER) {
        return Ok(text.to_string());
    }
    let format = non_empty_str(field(segment, "version_format"))
        .or_else(|| {
            platform_token.and_then(|pt| non_empty_str(field(pt, "os_version_token_format")))
        })
        .unwrap_or("plain");
    if format == "none" {
        return Err(format!(
            "template \"{template_id}\" platform token \"{pt_id}\" declares no OS version segment but its text carries one"
        ));
    }
    let value = match os_version_token(ctx) {
        Some(v) => v,
        None => {
            return Err(format!(
                "template \"{template_id}\" requires an OS version token, but the catalog records none and none was supplied"
            ))
        }
    };
    Ok(text.replace(OS_TOKEN_PLACEHOLDER, &format_os_version_token(format, &value)))
}

fn render_token_segment(ctx: &EngineContext, segment: &Value) -> Result<String, String> {
    let template_id = str_field(ctx.template, "id").unwrap_or("");
    let seg = seg_id(segment);
    let token_name = match non_empty_str(field(segment, "token_name")) {
        Some(n) => n,
        None => {
            return Err(format!(
                "template \"{template_id}\" segment {seg} records no token name"
            ))
        }
    };
    let joiner = match field(segment, "joiner").and_then(Value::as_str) {
        Some(j) => j,
        None => {
            return Err(format!(
                "template \"{template_id}\" segment {seg} records no joiner"
            ))
        }
    };
    let source = str_field(segment, "version_source").unwrap_or("");
    let raw: String = match source {
        "frozen_literal" => match non_empty_str(field(segment, "frozen_value")) {
            Some(v) => v.to_string(),
            None => {
                return Err(format!(
                    "template \"{template_id}\" segment {seg} declares a frozen literal but records no frozen value"
                ))
            }
        },
        "browser_version" | "engine_version" => {
            let value = if source == "browser_version" {
                ctx.inputs.browser_version.as_deref()
            } else {
                ctx.inputs.engine_version.as_deref()
            };
            match value.filter(|s| !s.is_empty()) {
                Some(v) => v.to_string(),
                None => {
                    return Err(if source == "browser_version" {
                        format!("template \"{template_id}\" requires a browser version; none was supplied")
                    } else {
                        format!("template \"{template_id}\" requires an engine version from its version mapping; none was supplied, and an engine version is never inferred from the browser version")
                    })
                }
            }
        }
        "shared_version_group" => {
            let group_id = str_field(segment, "version_group_id").unwrap_or("");
            let groups: &[Value] = ctx
                .mapping
                .get("version_groups")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let group = groups
                .iter()
                .find(|g| is_obj(g) && str_field(g, "group_id") == Some(group_id));
            let group = match group {
                Some(g) => g,
                None => {
                    return Err(format!(
                        "template \"{template_id}\" segment {seg} names version group \"{group_id}\", which its version mapping does not declare"
                    ))
                }
            };
            let members: &[Value] = group
                .get("member_segment_ids")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if !members.iter().any(|m| m.as_str() == Some(seg)) {
                return Err(format!(
                    "template \"{template_id}\" segment {seg} claims version group \"{group_id}\", but the mapping does not list it as a member"
                ));
            }
            let group_source = str_field(group, "source").unwrap_or("");
            if group_source != "browser_version" && group_source != "engine_version" {
                return Err(format!(
                    "template \"{template_id}\" version group \"{group_id}\" names the unknown version source \"{group_source}\""
                ));
            }
            let value = if group_source == "browser_version" {
                ctx.inputs.browser_version.as_deref()
            } else {
                ctx.inputs.engine_version.as_deref()
            };
            match value.filter(|s| !s.is_empty()) {
                Some(v) => v.to_string(),
                None => {
                    return Err(format!(
                        "template \"{template_id}\" requires a {} version for shared version group \"{group_id}\"; none was supplied",
                        if group_source == "engine_version" { "engine" } else { "browser" }
                    ))
                }
            }
        }
        _ => {
            return Err(format!(
                "template \"{template_id}\" segment {seg} declares the unsupported version source \"{source}\""
            ))
        }
    };
    let format = non_empty_str(field(segment, "version_format")).unwrap_or("full");
    let rendered = match format_version(format, &raw) {
        Some(r) => r,
        None => {
            return Err(format!(
                "the version \"{raw}\" for template \"{template_id}\" segment {seg} cannot be rendered in the \"{format}\" format"
            ))
        }
    };
    Ok(format!("{token_name}{joiner}{rendered}"))
}

/// Resolve the one verified unified template for an (os, browser)
/// pair, with exclusion enforcement.
pub fn resolve_unified_template<'a>(
    unified: &'a Value,
    os_id: &str,
    browser_id: &str,
) -> Result<&'a Value, String> {
    if !unified.get("sections").map_or(false, is_obj) {
        return Err(
            "the active catalog carries no unified dataset; unified generation is unavailable"
                .to_string(),
        );
    }
    if let Some(exclusion) = exclusion_for(unified, None, Some((os_id, browser_id))) {
        return Err(format!(
            "the combination {os_id} + {browser_id} is excluded by the catalog ({}); excluded combinations are never generated",
            str_field(exclusion, "id").unwrap_or("")
        ));
    }
    let matches: Vec<&Value> = section(unified, "ua_templates")
        .map(|templates| {
            templates
                .iter()
                .filter(|t| {
                    is_obj(t)
                        && str_field(t, "os_id") == Some(os_id)
                        && str_field(t, "browser_id") == Some(browser_id)
                        && str_field(t, "scope_status") == Some("active")
                })
                .collect()
        })
        .unwrap_or_default();
    match matches.len() {
        0 => Err(format!(
            "the unified catalog records no verified template for {os_id} + {browser_id}; generation fails closed rather than falling back to legacy data"
        )),
        1 => Ok(matches[0]),
        n => Err(format!(
            "the unified catalog records {n} verified templates for {os_id} + {browser_id}; the pair is ambiguous and generation fails closed"
        )),
    }
}

/// Render a version value in the format one named token segment
/// of a template declares — the declared transformation of that
/// token, read from the template's own token sequence in the
/// active catalog (never a hardcoded per-browser rule). The
/// mirror of the TypeScript engine's renderUnifiedSegmentVersion,
/// used by the device-driven (Layer-2) derivation in catalog.rs.
/// None when the template records no such token segment or the
/// value cannot be rendered in the declared format — callers fail
/// closed.
pub fn render_segment_version(
    unified: &Value,
    template: &Value,
    token_name: &str,
    value: &str,
) -> Option<String> {
    let template_id = str_field(template, "id")?;
    let sequence = token_sequence(unified, template_id)?;
    let segment = sequence.iter().find(|s| {
        is_obj(s)
            && str_field(s, "kind") == Some("token")
            && str_field(s, "token_name") == Some(token_name)
    })?;
    let format = non_empty_str(field(segment, "version_format")).unwrap_or("full");
    format_version(format, value)
}

/// Generate a UA from one verified unified template, by its exact
/// template id, assembling its ordered token sequence from the
/// declared bindings and the supplied version inputs.
pub fn generate_unified_ua(
    unified: &Value,
    template_id: &str,
    inputs: &UnifiedInputs,
) -> Result<String, String> {
    if !unified.get("sections").map_or(false, is_obj) {
        return Err(
            "the active catalog carries no unified dataset; unified generation is unavailable"
                .to_string(),
        );
    }
    match classification(unified, template_id) {
        Some("candidate") => {
            return Err(format!(
                "template \"{template_id}\" is a candidate example; candidate examples are never generation templates"
            ))
        }
        Some("deferred") => {
            return Err(format!(
                "template \"{template_id}\" is deferred; deferred records are not accessible for generation"
            ))
        }
        None => {
            if exclusion_for(unified, Some(template_id), None).is_some() {
                return Err(format!(
                    "\"{template_id}\" names an excluded record; excluded records are prohibited from generation"
                ));
            }
            return Err(format!(
                "the catalog has no unified template \"{template_id}\""
            ));
        }
        _ => {}
    }
    let template = match template(unified, template_id) {
        Some(t) if str_field(t, "scope_status") == Some("active") => t,
        _ => {
            return Err(format!(
                "template \"{template_id}\" is not an active unified template"
            ))
        }
    };
    let os_id = str_field(template, "os_id").unwrap_or("");
    let browser_id = str_field(template, "browser_id").unwrap_or("");
    if exclusion_for(unified, None, Some((os_id, browser_id))).is_some() {
        return Err(format!(
            "the combination {os_id} + {browser_id} is excluded by the catalog; excluded combinations are never generated"
        ));
    }
    let mapping = match version_mapping(unified, template_id) {
        Some(m) => m,
        None => {
            return Err(format!(
                "the unified catalog records no version mapping for template \"{template_id}\"; generation fails closed rather than guessing"
            ))
        }
    };
    let sequence = match token_sequence(unified, template_id) {
        Some(seq) if !seq.is_empty() => seq,
        _ => {
            return Err(format!(
                "template \"{template_id}\" carries no token sequence"
            ))
        }
    };
    let ctx = EngineContext { unified, template, mapping, inputs };
    let mut ua = String::new();
    for segment in sequence {
        if !is_obj(segment) {
            return Err(format!(
                "template \"{template_id}\" carries a malformed token segment"
            ));
        }
        match str_field(segment, "kind").unwrap_or("") {
            "literal" => match field(segment, "text").and_then(Value::as_str) {
                Some(text) => ua.push_str(text),
                None => {
                    return Err(format!(
                        "template \"{template_id}\" segment {} records no literal text",
                        seg_id(segment)
                    ))
                }
            },
            "platform" => ua.push_str(&render_platform_segment(&ctx, segment)?),
            "token" => ua.push_str(&render_token_segment(&ctx, segment)?),
            kind => {
                return Err(format!(
                    "template \"{template_id}\" segment {} has the unsupported kind \"{kind}\"",
                    seg_id(segment)
                ))
            }
        }
    }
    if ua.is_empty() {
        return Err(format!("template \"{template_id}\" produced an empty user agent"));
    }
    Ok(ua)
}

/// Whether assembling this template requires an engine-version
/// input: a token segment bound directly to the engine version, or
/// a member of a shared version group whose declared source is the
/// engine version.
fn template_needs_engine_version(unified: &Value, template: &Value) -> bool {
    let template_id = str_field(template, "id").unwrap_or("");
    let mapping = version_mapping(unified, template_id);
    let sequence = match token_sequence(unified, template_id) {
        Some(seq) => seq,
        None => return false,
    };
    for segment in sequence {
        if !is_obj(segment) || str_field(segment, "kind") != Some("token") {
            continue;
        }
        match str_field(segment, "version_source").unwrap_or("") {
            "engine_version" => return true,
            "shared_version_group" => {
                let group_id = str_field(segment, "version_group_id").unwrap_or("");
                if let Some(m) = mapping {
                    if let Some(groups) = m.get("version_groups").and_then(Value::as_array) {
                        if let Some(group) = groups
                            .iter()
                            .find(|g| is_obj(g) && str_field(g, "group_id") == Some(group_id))
                        {
                            if str_field(group, "source") == Some("engine_version") {
                                return true;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    false
}

/// Materialization-time version resolution (Stage 2C), the mirror
/// of resolveUnifiedMaterializationInputs: when the template's
/// declared bindings require an engine version, the only engine
/// version the catalog supplies for that template is the pairing
/// its own record carries (its recorded fixture pair). A selection
/// naming the recorded browser version resolves to the recorded
/// pair; any other browser version fails closed.
pub fn resolve_materialization_inputs(
    unified: &Value,
    template: &Value,
    browser_version: &str,
) -> Result<UnifiedInputs, String> {
    if !template_needs_engine_version(unified, template) {
        return Ok(UnifiedInputs {
            browser_version: Some(browser_version.to_string()),
            engine_version: None,
            os_version_token: None,
        });
    }
    let template_id = str_field(template, "id").unwrap_or("");
    let fixture = field(template, "fixture").filter(|f| is_obj(f));
    let recorded_browser = fixture.and_then(|f| non_empty_str(field(f, "browser_version")));
    let recorded_engine = fixture.and_then(|f| non_empty_str(field(f, "engine_version")));
    let (recorded_browser, recorded_engine) = match (recorded_browser, recorded_engine) {
        (Some(b), Some(e)) => (b, e),
        _ => {
            return Err(format!(
                "template \"{template_id}\" requires an engine version from its version mapping, but the catalog records no browser/engine version pairing for it; generation fails closed — an engine version is never inferred from the browser version"
            ))
        }
    };
    if recorded_browser != browser_version {
        return Err(format!(
            "the unified catalog records an engine version for {} only paired with browser version {recorded_browser} (engine {recorded_engine}); no engine version is recorded for browser version {browser_version}, and one is never inferred from the browser version",
            str_field(template, "browser_id").unwrap_or("")
        ));
    }
    Ok(UnifiedInputs {
        browser_version: Some(browser_version.to_string()),
        engine_version: Some(recorded_engine.to_string()),
        os_version_token: None,
    })
}
