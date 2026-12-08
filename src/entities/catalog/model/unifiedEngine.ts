import type { CatalogRead } from "./catalogRead.ts";

/** Unified generation engine (v2.3.0 Stage 2B). The ordered token
 *  sequence recorded on each verified unified template is the single
 *  source of truth for construction: the engine mechanically
 *  assembles the UA segment by segment from the template's declared
 *  bindings — literal segments verbatim, the platform segment from
 *  the bound platform token, and token segments from the version
 *  source each segment declares (a frozen literal, the browser
 *  version, the engine version, or a shared version group resolved
 *  through the template's version mapping). There is no global
 *  string replacement and no generic version substitution anywhere:
 *  a version is rendered only where a segment binds it, in the
 *  segment's own recorded format.
 *
 *  Browser and engine versions are independent inputs and are never
 *  interchanged. A shared version group feeds every member segment
 *  from the one source its mapping declares. Frozen compatibility
 *  literals (the Gecko 20100101 token, the WebKit compatibility
 *  numbers, the iOS 15E148 build token where a template declares
 *  it) are emitted exactly as recorded and nowhere else. An engine
 *  version is taken only from the explicit input the version
 *  mapping's coupling calls for — for Opera it is never inferred
 *  from the Opera version — and any unavailable required version is
 *  an explicit failure, never a plausible fabricated UA.
 *
 *  Verified-only enforcement lives here, not just in the UI: a
 *  direct template-ID request is classified through the facade
 *  before anything is assembled. Candidate examples can never
 *  become generation templates, deferred records are inaccessible,
 *  excluded records are prohibited, and an unknown classification
 *  fails closed. The engine reads only through the one CatalogRead
 *  facade it is given, so it can only ever serve the release that
 *  facade wraps — cross-sequence mixing is impossible by
 *  construction, and there is no legacy fallback: a snapshot with
 *  no unified dataset, or a unified dataset that lacks a required
 *  mapping, fails here instead of borrowing legacy data.
 *
 *  The engine is pure: it mutates nothing — not the snapshot, not
 *  the inputs, and never a profile. Existing profiles, manual UA
 *  overrides and stored fingerprints are untouched by generation;
 *  profile materialization keeps its own deliberate paths. */

export interface UnifiedVersionInputs {
  /** The browser version value, from the source the template's
   *  version mapping records. Required by every segment bound to
   *  the browser version or to a group sourced from it. */
  browserVersion?: string | null;
  /** The engine version value, independent of the browser version.
   *  Required by every segment bound to the engine version (the
   *  independent couplings: Edge, Opera, Yandex Chromium tokens). */
  engineVersion?: string | null;
  /** The OS version token override. When absent, the template's
   *  own recorded UA OS version token is used; the actual OS
   *  version is never substituted for it (a template may record a
   *  frozen token that deliberately differs from the actual OS
   *  version). */
  osVersionToken?: string | null;
}

export type UnifiedGenerationResult =
  | { ok: true; ua: string }
  | { ok: false; error: string };

const fail = (error: string): UnifiedGenerationResult => ({ ok: false, error });

const isObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: any): boolean => typeof v === "string" && v !== "";

const OS_TOKEN_PLACEHOLDER = "{os_version_token}";

/** Render a version value in a segment's recorded format. Returns
 *  null when the value cannot be rendered in that format — the
 *  caller turns that into an explicit failure. */
function formatVersion(format: string, value: string): string | null {
  switch (format) {
    case "full":
    case "frozen-literal":
      return value;
    case "major-minor": {
      const parts = value.split(".");
      if (!/^\d+$/.test(parts[0])) return null;
      return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : value;
    }
    case "reduced-major": {
      const major = value.split(".")[0];
      if (!/^\d+$/.test(major)) return null;
      return `${major}.0.0.0`;
    }
    default:
      return null;
  }
}

/** Render an OS version token in a platform token's recorded
 *  format. The recorded tokens are fixed points of their formats,
 *  so a captured token passes through unchanged. */
function formatOsVersionToken(format: string, value: string): string {
  switch (format) {
    case "nt-version":
      return /^\d+$/.test(value) ? `${value}.0` : value;
    case "underscore":
      return value.split(".").join("_");
    case "dotted":
      return value.split("_").join(".");
    default:
      return value;
  }
}

interface EngineContext {
  read: CatalogRead;
  template: any;
  mapping: any;
  inputs: UnifiedVersionInputs;
}

/** The OS version token for this generation: the caller's override
 *  when given, else the template's recorded UA OS version token.
 *  Null when neither exists — an explicit availability fact, never
 *  papered over with the actual OS version. */
function osVersionToken(ctx: EngineContext): string | null {
  if (isNonEmptyStr(ctx.inputs.osVersionToken)) return ctx.inputs.osVersionToken as string;
  return isNonEmptyStr(ctx.template.ua_os_version_token)
    ? (ctx.template.ua_os_version_token as string)
    : null;
}

function renderPlatformSegment(ctx: EngineContext, segment: any): string | { error: string } {
  const templateId = ctx.template.id;
  const ptId = isNonEmptyStr(segment.platform_token_id)
    ? segment.platform_token_id
    : ctx.template.platform_token_id;
  if (!isNonEmptyStr(ptId)) {
    return { error: `template "${templateId}" segment ${segment.segment_id} names no platform token` };
  }
  const platformToken = ctx.read.platformToken(ptId);
  if (platformToken === null || !isNonEmptyStr(platformToken.token_text)) {
    return {
      error: `template "${templateId}" names platform token "${ptId}", which the catalog does not record`,
    };
  }
  const text = platformToken.token_text as string;
  if (!text.includes(OS_TOKEN_PLACEHOLDER)) return text;
  const format = isNonEmptyStr(segment.version_format)
    ? segment.version_format
    : isNonEmptyStr(platformToken.os_version_token_format)
      ? platformToken.os_version_token_format
      : "plain";
  if (format === "none") {
    return {
      error: `template "${templateId}" platform token "${ptId}" declares no OS version segment but its text carries one`,
    };
  }
  const value = osVersionToken(ctx);
  if (value === null) {
    return {
      error: `template "${templateId}" requires an OS version token, but the catalog records none and none was supplied`,
    };
  }
  return text.split(OS_TOKEN_PLACEHOLDER).join(formatOsVersionToken(format, value));
}

/** Resolve the version value one token segment is bound to, in the
 *  segment's own format. Every unavailable or inconsistent binding
 *  is an explicit error — never a substitution. */
function renderTokenSegment(ctx: EngineContext, segment: any): string | { error: string } {
  const templateId = ctx.template.id;
  const segId = segment.segment_id;
  if (!isNonEmptyStr(segment.token_name)) {
    return { error: `template "${templateId}" segment ${segId} records no token name` };
  }
  if (typeof segment.joiner !== "string") {
    return { error: `template "${templateId}" segment ${segId} records no joiner` };
  }
  const source = segment.version_source;
  let raw: string | null = null;
  if (source === "frozen_literal") {
    if (!isNonEmptyStr(segment.frozen_value)) {
      return {
        error: `template "${templateId}" segment ${segId} declares a frozen literal but records no frozen value`,
      };
    }
    raw = segment.frozen_value as string;
  } else if (source === "browser_version" || source === "engine_version") {
    const value = source === "browser_version" ? ctx.inputs.browserVersion : ctx.inputs.engineVersion;
    if (!isNonEmptyStr(value)) {
      return {
        error:
          source === "browser_version"
            ? `template "${templateId}" requires a browser version; none was supplied`
            : `template "${templateId}" requires an engine version from its version mapping; none was supplied, and an engine version is never inferred from the browser version`,
      };
    }
    raw = value as string;
  } else if (source === "shared_version_group") {
    const groupId = segment.version_group_id;
    const groups = Array.isArray(ctx.mapping.version_groups) ? ctx.mapping.version_groups : [];
    const group = groups.find((g: any) => isObj(g) && g.group_id === groupId);
    if (group === undefined) {
      return {
        error: `template "${templateId}" segment ${segId} names version group "${groupId}", which its version mapping does not declare`,
      };
    }
    if (!Array.isArray(group.member_segment_ids) || !group.member_segment_ids.includes(segId)) {
      return {
        error: `template "${templateId}" segment ${segId} claims version group "${groupId}", but the mapping does not list it as a member`,
      };
    }
    if (group.source !== "browser_version" && group.source !== "engine_version") {
      return {
        error: `template "${templateId}" version group "${groupId}" names the unknown version source "${group.source}"`,
      };
    }
    const value = group.source === "browser_version" ? ctx.inputs.browserVersion : ctx.inputs.engineVersion;
    if (!isNonEmptyStr(value)) {
      return {
        error: `template "${templateId}" requires a ${group.source === "engine_version" ? "engine" : "browser"} version for shared version group "${groupId}"; none was supplied`,
      };
    }
    raw = value as string;
  } else {
    return {
      error: `template "${templateId}" segment ${segId} declares the unsupported version source "${source}"`,
    };
  }
  const format = isNonEmptyStr(segment.version_format) ? segment.version_format : "full";
  const rendered = formatVersion(format, raw);
  if (rendered === null) {
    return {
      error: `the version "${raw}" for template "${templateId}" segment ${segId} cannot be rendered in the "${format}" format`,
    };
  }
  return `${segment.token_name}${segment.joiner}${rendered}`;
}

/** Whether the catalog records an exclusion for this exact record
 *  id, or for the (os, browser) combination. Exclusions are
 *  prohibitions recorded as data; the engine enforces them. */
export function unifiedExclusionFor(
  read: CatalogRead,
  idOrCombo: { id?: string; osId?: string; browserId?: string },
): any | null {
  const exclusions = read.exclusions();
  if (exclusions === null) return null;
  for (const e of exclusions) {
    if (!isObj(e)) continue;
    if (idOrCombo.id !== undefined && e.id === idOrCombo.id) return e;
    if (
      idOrCombo.osId !== undefined &&
      e.exclusion_kind === "combination" &&
      e.os_id === idOrCombo.osId &&
      e.browser_slug === idOrCombo.browserId
    ) {
      return e;
    }
  }
  return null;
}

/** Resolve the one verified unified template for an (os, browser)
 *  pair, with exclusion enforcement. Used by selection-based
 *  callers; direct template-ID generation goes through
 *  generateUnifiedUa. */
export function resolveUnifiedTemplate(
  read: CatalogRead,
  osId: string,
  browserId: string,
): { ok: true; template: any } | { ok: false; error: string } {
  if (!read.hasUnifiedDataset()) {
    return { ok: false, error: "the active catalog carries no unified dataset; unified generation is unavailable" };
  }
  const exclusion = unifiedExclusionFor(read, { osId, browserId });
  if (exclusion !== null) {
    return {
      ok: false,
      error: `the combination ${osId} + ${browserId} is excluded by the catalog (${exclusion.id}); excluded combinations are never generated`,
    };
  }
  const matches = (read.unifiedTemplates() ?? []).filter(
    (t: any) => isObj(t) && t.os_id === osId && t.browser_id === browserId && t.scope_status === "active",
  );
  if (matches.length === 0) {
    return {
      ok: false,
      error: `the unified catalog records no verified template for ${osId} + ${browserId}; generation fails closed rather than falling back to legacy data`,
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      error: `the unified catalog records ${matches.length} verified templates for ${osId} + ${browserId}; the pair is ambiguous and generation fails closed`,
    };
  }
  return { ok: true, template: matches[0] };
}

/** Render a version value in the format one named token segment of
 *  a template declares — the declared transformation of that token,
 *  read from the template's own token sequence in the active
 *  catalog (never a hardcoded per-browser rule). Used by the
 *  device-driven (Layer-2) paths, whose UA shape is built around
 *  the selected device while the browser token still follows the
 *  verified template's declared binding. Returns null when the
 *  template records no such token segment or the value cannot be
 *  rendered in the declared format — callers fail closed. */
export function renderUnifiedSegmentVersion(
  read: CatalogRead,
  template: any,
  tokenName: string,
  value: string,
): string | null {
  const sequence = read.tokenSequence(template?.id);
  if (sequence === null) return null;
  const segment = sequence.find(
    (s: any) => isObj(s) && s.kind === "token" && s.token_name === tokenName,
  );
  if (segment === undefined) return null;
  const format = isNonEmptyStr(segment.version_format) ? segment.version_format : "full";
  return formatVersion(format, value);
}

/** Whether assembling this template requires an engine-version
 *  input: a token segment bound directly to the engine version, or
 *  a member of a shared version group whose declared source is the
 *  engine version. Judged only from the template's own token
 *  sequence and its version mapping's declared bindings. Exported
 *  (v2.3.0 Stage 3B, ruling G1) so the User-Agent Studio can show
 *  or hide its engine-version field from the same fact the engine
 *  itself judges by — never a duplicate derivation. */
export function templateNeedsEngineVersion(read: CatalogRead, template: any): boolean {
  const mapping = read.versionMapping(template.id);
  const groups = new Map<string, any>(
    (Array.isArray(mapping?.version_groups) ? mapping.version_groups : [])
      .filter((g: any) => isObj(g) && isNonEmptyStr(g.group_id))
      .map((g: any) => [g.group_id as string, g]),
  );
  for (const segment of read.tokenSequence(template.id) ?? []) {
    if (!isObj(segment) || segment.kind !== "token") continue;
    if (segment.version_source === "engine_version") return true;
    if (segment.version_source === "shared_version_group") {
      const group = groups.get(segment.version_group_id);
      if (group !== undefined && group.source === "engine_version") return true;
    }
  }
  return false;
}

export type UnifiedMaterializationResult =
  | { ok: true; inputs: UnifiedVersionInputs }
  | { ok: false; error: string };

/** Materialization-time version resolution (v2.3.0 Stage 2C).
 *  Profile generation selects a template and a browser version; the
 *  engine version such a selection needs is resolved HERE, from the
 *  active catalog alone: when the template's declared bindings
 *  require an engine version, the only engine version the catalog
 *  supplies for that template is the one its own record pairs with
 *  a browser version — the template's recorded fixture pairing,
 *  which its version mapping's coupling declares (for the
 *  independent couplings — Edge, Opera, Yandex — the two values are
 *  separate recorded facts, never assumed equal). A selection whose
 *  browser version is the recorded one resolves to the recorded
 *  pair; any other browser version has NO recorded pairing and
 *  fails closed. An engine version is never inferred from the
 *  browser version, never borrowed from another record, and never
 *  replaced by a hardcoded substitute. Templates whose bindings
 *  need no engine version resolve to the browser version alone. */
export function resolveUnifiedMaterializationInputs(
  read: CatalogRead,
  template: any,
  browserVersion: string,
): UnifiedMaterializationResult {
  const failMat = (error: string): UnifiedMaterializationResult => ({ ok: false, error });
  if (!templateNeedsEngineVersion(read, template)) {
    return { ok: true, inputs: { browserVersion } };
  }
  const fixture = isObj(template?.fixture) ? template.fixture : null;
  const recordedBrowser =
    fixture !== null && isNonEmptyStr(fixture.browser_version) ? (fixture.browser_version as string) : null;
  const recordedEngine =
    fixture !== null && isNonEmptyStr(fixture.engine_version) ? (fixture.engine_version as string) : null;
  if (recordedBrowser === null || recordedEngine === null) {
    return failMat(
      `template "${template.id}" requires an engine version from its version mapping, but the catalog records no browser/engine version pairing for it; generation fails closed — an engine version is never inferred from the browser version`,
    );
  }
  if (recordedBrowser !== browserVersion) {
    return failMat(
      `the unified catalog records an engine version for ${template.browser_id} only paired with browser version ${recordedBrowser} (engine ${recordedEngine}); no engine version is recorded for browser version ${browserVersion}, and one is never inferred from the browser version`,
    );
  }
  return { ok: true, inputs: { browserVersion, engineVersion: recordedEngine } };
}

/** Generate a UA from one verified unified template, by its exact
 *  template id, assembling its ordered token sequence from the
 *  declared bindings and the supplied version inputs. */
export function generateUnifiedUa(
  read: CatalogRead,
  templateId: string,
  inputs: UnifiedVersionInputs = {},
): UnifiedGenerationResult {
  if (!read.hasUnifiedDataset()) {
    return fail("the active catalog carries no unified dataset; unified generation is unavailable");
  }
  const classification = read.templateClassification(templateId);
  if (classification === "candidate") {
    return fail(
      `template "${templateId}" is a candidate example; candidate examples are never generation templates`,
    );
  }
  if (classification === "deferred") {
    return fail(`template "${templateId}" is deferred; deferred records are not accessible for generation`);
  }
  if (classification === null) {
    if (unifiedExclusionFor(read, { id: templateId }) !== null) {
      return fail(`"${templateId}" names an excluded record; excluded records are prohibited from generation`);
    }
    return fail(`the catalog has no unified template "${templateId}"`);
  }
  const template = read.unifiedTemplate(templateId);
  if (template === null || template.scope_status !== "active") {
    return fail(`template "${templateId}" is not an active unified template`);
  }
  if (
    unifiedExclusionFor(read, { osId: template.os_id, browserId: template.browser_id }) !== null
  ) {
    return fail(
      `the combination ${template.os_id} + ${template.browser_id} is excluded by the catalog; excluded combinations are never generated`,
    );
  }
  const mapping = read.versionMapping(templateId);
  if (mapping === null) {
    return fail(
      `the unified catalog records no version mapping for template "${templateId}"; generation fails closed rather than guessing`,
    );
  }
  const sequence = read.tokenSequence(templateId);
  if (sequence === null || sequence.length === 0) {
    return fail(`template "${templateId}" carries no token sequence`);
  }
  const ctx: EngineContext = { read, template, mapping, inputs };
  let ua = "";
  for (const segment of sequence) {
    if (!isObj(segment)) return fail(`template "${templateId}" carries a malformed token segment`);
    if (segment.kind === "literal") {
      if (typeof segment.text !== "string") {
        return fail(`template "${templateId}" segment ${segment.segment_id} records no literal text`);
      }
      ua += segment.text;
    } else if (segment.kind === "platform") {
      const rendered = renderPlatformSegment(ctx, segment);
      if (typeof rendered !== "string") return fail(rendered.error);
      ua += rendered;
    } else if (segment.kind === "token") {
      const rendered = renderTokenSegment(ctx, segment);
      if (typeof rendered !== "string") return fail(rendered.error);
      ua += rendered;
    } else {
      return fail(`template "${templateId}" segment ${segment.segment_id} has the unsupported kind "${segment.kind}"`);
    }
  }
  if (ua === "") return fail(`template "${templateId}" produced an empty user agent`);
  return { ok: true, ua };
}
