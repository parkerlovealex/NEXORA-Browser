import type { UaConfig, UaSelection } from "./types";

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
  return {
    schema_version: 1,
    mode: raw.mode,
    selected,
    custom_override: raw.custom_override === true,
    ...(raw.origin === "legacy" ? { origin: "legacy" as const } : {}),
  };
}

/// The deep copy `toStored` writes, so later form edits never mutate a
/// payload already handed to the backend.
export function cloneUaConfig(cfg: UaConfig): UaConfig {
  return JSON.parse(JSON.stringify(cfg)) as UaConfig;
}

/// What `toStored` must write for `ua_config` (Phase 4.3c.1a): the form's
/// parsed config when it carries one; otherwise, when the stored profile
/// HAS a `ua_config` key the form could not parse (malformed or a future
/// shape), that original block verbatim — malformed data is preserved,
/// never silently discarded. `undefined` = write nothing (genuine legacy).
export function uaConfigForStored(formCfg: UaConfig | null, prev: any): unknown {
  if (formCfg) return cloneUaConfig(formCfg);
  if (prev && typeof prev === "object" && "ua_config" in prev && prev.ua_config !== undefined) {
    return JSON.parse(JSON.stringify(prev.ua_config));
  }
  return undefined;
}
