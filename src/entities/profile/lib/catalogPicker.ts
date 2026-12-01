import type { CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import type { UaConfig, UaSelection } from "../model/types.ts";
import type { CatalogEngineResult } from "./catalogEngine.ts";
import { platformFieldsForOs } from "./platformFields.ts";
import { generateBrowserUa, generateVerifiedAppUa, type UaGenerationResult } from "./uaGenerator.ts";

/** Catalog picker model (Phase 5.4.3.1). Pure and leaf-local: a validated
 *  bundled snapshot and the catalog engine descriptor go in; the desktop
 *  options and the form patch for a chosen option come out. No UI, no
 *  profile writes, no fetching.
 *
 *  The generator remains authoritative (GPT's amendment D): every
 *  option's status is the accepted generator's own verdict for that
 *  selection — eligible, not-applicable (generated, laboratory/export
 *  only), or rejected with the generator's exact reason. This module
 *  contains no compatibility logic of its own and constructs no UA
 *  strings.
 *
 *  The pick patch also carries the approved per-OS platform mapping
 *  (5.4.3.1 audit, ruled in the 5.4.3.1 acceptance): navigator.platform
 *  always, client_hints.platform when a hints object exists — applied
 *  through the form fields and toStored in 5.4.3.2. */

export type CatalogOptionStatus = "eligible" | "not-applicable" | "rejected";

export interface CatalogOption {
  platform: "windows" | "macos";
  browserId: string;
  browserVersion: string;
  selection: UaSelection;
  status: CatalogOptionStatus;
  /** The generated UA — present whenever the generator produced one
   *  (eligible and not-applicable alike). Only eligible options may be
   *  applied. */
  ua?: string;
  /** The generator's own reason, verbatim — present for not-applicable
   *  and rejected options. Never a locally invented explanation. */
  reason?: string;
}

export type CatalogOptionsResult =
  | { ok: true; options: CatalogOption[] }
  | { ok: false; error: string };

/** Every Windows/macOS browser version the bundled snapshot carries,
 *  each judged by the generator against the installed engine. An unknown
 *  engine fails the whole enumeration (the 5.4.2.3 rule: no catalog
 *  decision without a real descriptor). */
export function desktopCatalogOptions(
  snapshot: CatalogSnapshot,
  engine: CatalogEngineResult,
): CatalogOptionsResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const options: CatalogOption[] = [];
  for (const platform of ["windows", "macos"] as const) {
    const browsers = snapshot.desktop?.platforms?.[platform]?.browsers ?? {};
    for (const [browserId, browser] of Object.entries<any>(browsers)) {
      const versions = Array.isArray(browser?.versions) ? browser.versions : [];
      for (const record of versions) {
        const browserVersion = record?.uaVersion;
        if (typeof browserVersion !== "string" || browserVersion === "") continue;
        const selection: UaSelection = {
          catalog_release_id: snapshot.releaseId,
          platform,
          device_id: null,
          browser_id: browserId,
          browser_version: browserVersion,
          template_id: null,
        };
        const res = generateBrowserUa(snapshot, selection, { engineVersion: engine.engineVersion });
        if (!res.ok) {
          options.push({ platform, browserId, browserVersion, selection, status: "rejected", reason: res.error });
        } else if (res.application === "eligible") {
          options.push({ platform, browserId, browserVersion, selection, status: "eligible", ua: res.ua });
        } else {
          options.push({ platform, browserId, browserVersion, selection, status: "not-applicable", ua: res.ua, reason: res.reason });
        }
      }
    }
  }
  return { ok: true, options };
}

export type CatalogPickResult =
  | {
      ok: true;
      user_agent: string;
      ua_config: UaConfig;
      /** The approved per-OS platform mapping for the pick (5.4.3.1
       *  audit): written to navigator.platform always, and to
       *  client_hints.platform when a hints object exists. */
      navigator_platform: string;
      client_hints_platform: string;
    }
  | { ok: false; error: string };

/** The form patch for applying a chosen option (Phase 5.4.3.1; the
 *  wiring that applies it to the form lands in 5.4.3.2/5.4.3.3).
 *
 *  Provenance (GPT's amendment A): the existing config is updated, not
 *  replaced — its origin is preserved; the selection is set,
 *  custom_override cleared, and any obsolete override_base removed.
 *  Malformed stored configurations (amendment B): when the stored block
 *  could not be parsed, the picker refuses — the original block is never
 *  silently replaced. Only eligible options may be applied. */
export function catalogPickPatch(
  current: { ua_config: UaConfig | null; ua_config_unparsed?: boolean },
  option: CatalogOption,
): CatalogPickResult {
  if (current.ua_config_unparsed) {
    return {
      ok: false,
      error: "this profile's stored UA configuration could not be parsed; the catalog picker cannot replace it",
    };
  }
  if (option.status !== "eligible" || !option.ua) {
    return { ok: false, error: option.reason ?? "this catalog option cannot be applied" };
  }
  const base: UaConfig =
    current.ua_config ?? { schema_version: 1, mode: "browser", selected: null, custom_override: false };
  const { override_base: _dropped, ...rest } = base;
  const fields = platformFieldsForOs(option.platform);
  if (!fields) return { ok: false, error: `no platform mapping is established for ${option.platform}` };
  return {
    ok: true,
    user_agent: option.ua,
    ua_config: { ...rest, mode: "browser", selected: { ...option.selection }, custom_override: false },
    navigator_platform: fields.navigatorPlatform,
    client_hints_platform: fields.clientHintsPlatform,
  };
}

/** Regenerate a stored selection through the accepted generator — the
 *  browser path, or the verified-template path for application
 *  selections. The single regeneration route for provenance and Clear. */
export function regenerateSelection(
  snapshot: CatalogSnapshot,
  selection: UaSelection,
  engine: CatalogEngineResult,
): UaGenerationResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const opts = { engineVersion: engine.engineVersion };
  return selection.template_id
    ? generateVerifiedAppUa(snapshot, selection, opts)
    : generateBrowserUa(snapshot, selection, opts);
}

/** Whether the profile's CURRENT effective UA is verified catalog-
 *  derived (Phase 5.4.3.2, GPT's preset-interaction direction): the
 *  stored selection regenerates successfully AND its UA byte-matches
 *  the effective UA. A selection alone proves nothing — a complete
 *  preset may have replaced the UA since (the selection is preserved
 *  by that operation), and a stale release or unknown engine cannot
 *  establish derivation. Used for override-baseline provenance only;
 *  any successful generation counts here (the UA is the catalog's,
 *  eligible or not) — Clear below is stricter and requires eligible. */
export function catalogDerivedBaseline(
  snapshot: CatalogSnapshot | null,
  engine: CatalogEngineResult,
  cfg: UaConfig | null,
  currentUa: string,
): boolean {
  if (!snapshot || !cfg?.selected) return false;
  const res = regenerateSelection(snapshot, cfg.selected, engine);
  return res.ok && res.ua === currentUa;
}

export type CatalogClearResult =
  | { ok: true; user_agent: string; ua_config: UaConfig }
  | { ok: false; error: string };

/** Catalog-specific Clear override (Phase 5.4.3.2). A catalog baseline
 *  is restored ONLY by re-deriving it: the selection regenerates
 *  through the accepted generator under the actual installed engine,
 *  the result must be eligible, and it must byte-match the captured
 *  override_base — otherwise Clear is blocked with the diagnostic and
 *  the override stays active. The legacy token-alignment restore
 *  (uaRestoredBaseline) is never used for catalog baselines. The
 *  selection itself remains intact. */
export function catalogClearOverride(
  cfg: UaConfig | null,
  snapshot: CatalogSnapshot | null,
  engine: CatalogEngineResult,
): CatalogClearResult {
  const base = cfg?.override_base;
  if (!cfg?.custom_override || !base || base.source !== "catalog") {
    return { ok: false, error: "this override has no catalog baseline to restore" };
  }
  if (!cfg.selected) {
    return { ok: false, error: "the catalog selection is missing, so the baseline cannot be re-derived" };
  }
  if (!snapshot) {
    return { ok: false, error: "the bundled catalog is unavailable, so the baseline cannot be re-derived" };
  }
  const res = regenerateSelection(snapshot, cfg.selected, engine);
  if (!res.ok) return { ok: false, error: res.error };
  if (res.application !== "eligible") {
    return { ok: false, error: res.reason ?? "the regenerated selection is not eligible for a live runtime" };
  }
  if (res.ua !== base.user_agent) {
    return {
      ok: false,
      error: "the regenerated user agent does not match the captured catalog baseline; the override stays active",
    };
  }
  const { override_base: _dropped, ...rest } = cfg;
  return { ok: true, user_agent: res.ua, ua_config: { ...rest, custom_override: false } };
}
