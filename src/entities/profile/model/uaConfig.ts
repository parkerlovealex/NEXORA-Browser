import type { UaConfig, UaOverrideBase, UaSelection } from "./types";

/** Pure helpers for the profile `ua_config` block (Phase 4.3c). Kept in a
 *  leaf module — no directory imports — so the repo's `node --test` unit
 *  runner can import it directly, like the other model leaves. */

/// Parse a stored `ua_config` defensively: anything malformed reads as null
/// (legacy), never as a fabricated selection. Unknown extra keys are dropped
/// here but survive in the stored payload itself, because `toStored` only
/// writes this block when the form carries one.
export function parseUaConfig(raw: any): UaConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.schema_version !== 1) return null;
  if (raw.mode !== "browser" && raw.mode !== "application") return null;
  const str = (v: any): string | null => (typeof v === "string" ? v : null);
  let selected: UaSelection | null = null;
  if (raw.selected != null) {
    if (typeof raw.selected !== "object" || Array.isArray(raw.selected)) return null;
    selected = {
      catalog_release_id: str(raw.selected.catalog_release_id),
      platform: str(raw.selected.platform),
      device_id: str(raw.selected.device_id),
      browser_id: str(raw.selected.browser_id),
      browser_version: str(raw.selected.browser_version),
      template_id: str(raw.selected.template_id),
    };
  }
  let override_base: UaOverrideBase | undefined;
  if (raw.override_base != null) {
    const b = raw.override_base;
    if (typeof b !== "object" || Array.isArray(b)) return null;
    if (typeof b.user_agent !== "string" || b.user_agent === "") return null;
    if (b.source !== "donor" && b.source !== "catalog" && b.source !== "engine-default" && b.source !== "stored") return null;
    override_base = { user_agent: b.user_agent, source: b.source };
  }
  const origin =
    raw.origin === "legacy" || raw.origin === "engine-default" || raw.origin === "donor"
      ? (raw.origin as UaConfig["origin"])
      : undefined;
  return {
    schema_version: 1,
    mode: raw.mode,
    selected,
    custom_override: raw.custom_override === true,
    ...(origin ? { origin } : {}),
    ...(override_base ? { override_base } : {}),
  };
}

export type UaClass = "legacy" | "normal" | "manual-override" | "invalid";

/** The shared profile classifier (Phase 4.3c.6) — the TypeScript mirror of
 *  `classify` in the Rust `ua-validation` crate; both are tested against
 *  `ua-classifier-fixtures.json`. It reads the RAW stored block, never a
 *  parsed model, and answers which migration/validation policy applies.
 *
 *  Shape rules — any failure makes the block "invalid" (a state of its
 *  own: the data is preserved verbatim, no policy privileges are inferred
 *  from it, and the authoritative write boundary fails closed):
 *  S1 the block is a plain object; S2 schema_version is exactly 1;
 *  S3 mode is "browser" or "application"; S4 custom_override, when
 *  present, is a boolean; S5 selected, when present, is null or a plain
 *  object whose known fields are strings or null; S6 origin, when
 *  present, is "legacy" | "engine-default" | "donor"; S7 override_base,
 *  when present, is { user_agent: non-empty string, source: "donor" |
 *  "catalog" | "engine-default" | "stored" }.
 *
 *  Precedence for a well-formed block (GPT's exact order):
 *  P1 custom_override is true → "manual-override";
 *  P2 selected is not null → "normal";
 *  P3 origin is "legacy" → "legacy";
 *  P4 otherwise → "normal".
 *  An absent block (undefined, or an explicit null in storage) is
 *  "legacy". Classification is not validity: a manual-override without
 *  an override_base still classifies as manual-override — the missing
 *  baseline is a data defect reported separately, never a reclassification. */
export function classifyUa(raw: unknown): UaClass {
  if (raw === undefined || raw === null) return "legacy";
  if (typeof raw !== "object" || Array.isArray(raw)) return "invalid";
  const r = raw as Record<string, unknown>;
  if (r.schema_version !== 1) return "invalid";
  if (r.mode !== "browser" && r.mode !== "application") return "invalid";
  if (r.custom_override !== undefined && typeof r.custom_override !== "boolean") return "invalid";
  if (r.selected !== undefined && r.selected !== null) {
    if (typeof r.selected !== "object" || Array.isArray(r.selected)) return "invalid";
    for (const k of ["catalog_release_id", "platform", "device_id", "browser_id", "browser_version", "template_id"]) {
      const v = (r.selected as Record<string, unknown>)[k];
      if (v !== undefined && v !== null && typeof v !== "string") return "invalid";
    }
  }
  if (r.origin !== undefined && r.origin !== "legacy" && r.origin !== "engine-default" && r.origin !== "donor") {
    return "invalid";
  }
  if (r.override_base !== undefined && r.override_base !== null) {
    const b = r.override_base as Record<string, unknown>;
    if (typeof b !== "object" || Array.isArray(b)) return "invalid";
    if (typeof b.user_agent !== "string" || b.user_agent === "") return "invalid";
    if (b.source !== "donor" && b.source !== "catalog" && b.source !== "engine-default" && b.source !== "stored") {
      return "invalid";
    }
  }
  if (r.custom_override === true) return "manual-override";
  if (r.selected !== undefined && r.selected !== null) return "normal";
  if (r.origin === "legacy") return "legacy";
  return "normal";
}

/// The deep copy `toStored` writes, so later form edits never mutate a
/// payload already handed to the backend.
export function cloneUaConfig(cfg: UaConfig): UaConfig {
  return JSON.parse(JSON.stringify(cfg)) as UaConfig;
}

/// What `toStored` must write for `ua_config`. Precedence:
/// 1. The form's parsed config, cloned (Phase 4.3c.1a) — with provenance
///    stamping: an origin-less config written for a profile that had NO
///    stored ua_config gains the origin describing its entry into the
///    provenance system (Commit 3 correction).
/// 2. When the stored profile HAS a `ua_config` key the form could not
///    parse (malformed or a future shape), that original block verbatim —
///    malformed data is preserved byte-for-byte, never silently discarded.
/// 3. First-save provenance (Phase 4.3c.6, Commit 3): no config anywhere —
///    write the marker that records what actually happened. An existing
///    profile gets origin "legacy" (and stays legacy-classified: no
///    selection, no override); a new profile gets "engine-default", or
///    "donor" when it was built from a fingerprint donor. `selected` is
///    null in every marker — a catalog selection is never fabricated.
export function uaConfigForStored(
  formCfg: UaConfig | null,
  prev: any,
  opts?: { isNew?: boolean; fromDonor?: boolean },
): unknown {
  const prevHasKey =
    !!prev && typeof prev === "object" && "ua_config" in prev && prev.ua_config !== undefined;
  const markerOrigin = opts?.isNew ? (opts.fromDonor ? "donor" : "engine-default") : "legacy";
  if (formCfg) {
    const cloned = cloneUaConfig(formCfg);
    // Provenance stamping (Commit 3 correction): a config created during
    // this editing session (an edit-time override, typically) carries no
    // origin yet. When the stored profile had NO ua_config at all, this
    // save is the profile's entry into the provenance system, so stamp
    // the origin that describes it — a legacy profile keeps its legacy
    // origin even while an override classifies it manual-override. When
    // prev HAS a key, the form config came from it: never rewrite its
    // origin.
    if (cloned.origin === undefined && !prevHasKey) cloned.origin = markerOrigin;
    return cloned;
  }
  if (prevHasKey) {
    return JSON.parse(JSON.stringify(prev.ua_config));
  }
  return { schema_version: 1, mode: "browser", selected: null, custom_override: false, origin: markerOrigin };
}
