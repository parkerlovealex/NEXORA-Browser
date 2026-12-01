import type { CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import type { UaConfig, UaSelection } from "../model/types.ts";
import type { CatalogEngineResult } from "./catalogEngine.ts";
import { generateBrowserUa } from "./uaGenerator.ts";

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
 *  Platform fields (navigator.platform, client_hints.platform) are
 *  deliberately NOT part of the patch in this sub-step: their mappings
 *  are established by the 5.4.3.1 preset audit and ruled on before the
 *  wiring lands. */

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
  | { ok: true; user_agent: string; ua_config: UaConfig }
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
  return {
    ok: true,
    user_agent: option.ua,
    ua_config: { ...rest, mode: "browser", selected: { ...option.selection }, custom_override: false },
  };
}
