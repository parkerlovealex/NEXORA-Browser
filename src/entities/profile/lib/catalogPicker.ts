import type { CatalogRead } from "../../catalog/model/catalogRead.ts";
import type { UaConfig, UaOverrideBaseSource, UaSelection } from "../model/types.ts";
import type { CatalogEngineResult } from "./catalogEngine.ts";
import { platformFieldsForOs } from "./platformFields.ts";
import { generateBrowserUa, generateVerifiedAppUa, type UaGenerationResult } from "./uaGenerator.ts";
import { normalizeOs } from "./uaConsistency.ts";

/** Catalog picker model (Phase 5.4.3.1). Pure and leaf-local: a validated
 *  CatalogRead facade (v2.3.0 Stage 2A) and the catalog engine descriptor go in; the desktop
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
  /** The selection's platform: "windows" | "macos" for desktop options,
   *  "android" for Android options (Phase 5.4.4). */
  platform: string;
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
/** Map one generator verdict to a picker option — the ONLY place a
 *  status is assigned, shared by the desktop and Android enumerations
 *  so the two can never drift. */
function optionFromGeneration(selection: UaSelection, res: UaGenerationResult): CatalogOption {
  const platform = selection.platform as string;
  const browserId = selection.browser_id as string;
  const browserVersion = selection.browser_version as string;
  if (!res.ok) return { platform, browserId, browserVersion, selection, status: "rejected", reason: res.error };
  if (res.application === "eligible") {
    return { platform, browserId, browserVersion, selection, status: "eligible", ua: res.ua };
  }
  return { platform, browserId, browserVersion, selection, status: "not-applicable", ua: res.ua, reason: res.reason };
}

export function desktopCatalogOptions(
  read: CatalogRead,
  engine: CatalogEngineResult,
): CatalogOptionsResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const options: CatalogOption[] = [];
  const enumerated = new Set<string>();
  for (const platform of ["windows", "macos"] as const) {
    const browsers = read.desktopBrowsers(platform);
    for (const [browserId, browser] of Object.entries<any>(browsers)) {
      const versions = Array.isArray(browser?.versions) ? browser.versions : [];
      for (const record of versions) {
        const browserVersion = record?.uaVersion;
        if (typeof browserVersion !== "string" || browserVersion === "") continue;
        enumerated.add(`${platform}:${browserId}`);
        const selection: UaSelection = {
          catalog_release_id: read.releaseId,
          platform,
          device_id: null,
          browser_id: browserId,
          browser_version: browserVersion,
          template_id: null,
        };
        options.push(
          optionFromGeneration(selection, generateBrowserUa(read, selection, { engineVersion: engine.engineVersion })),
        );
      }
    }
  }
  // Unified-only desktop browsers (v2.3.0 Stage 2C): a verified
  // unified template whose (platform, browser) pair the legacy
  // desktop records do not enumerate at all — Yandex is the live
  // case — is offered at the one browser version the unified
  // catalog records for it, its fixture pairing's browser version,
  // and judged by the same generator. Pairs the legacy enumeration
  // already covers are never duplicated here; their versions are
  // judged through the unified engine by the loop above.
  if (read.hasUnifiedDataset()) {
    for (const template of read.unifiedTemplates() ?? []) {
      const platform = template?.os_id;
      const browserId = template?.browser_id;
      if (platform !== "windows" && platform !== "macos") continue;
      if (typeof browserId !== "string" || browserId === "") continue;
      if (template?.scope_status !== "active") continue;
      if (enumerated.has(`${platform}:${browserId}`)) continue;
      const browserVersion = template?.fixture?.browser_version;
      if (typeof browserVersion !== "string" || browserVersion === "") continue;
      enumerated.add(`${platform}:${browserId}`);
      const selection: UaSelection = {
        catalog_release_id: read.releaseId,
        platform,
        device_id: null,
        browser_id: browserId,
        browser_version: browserVersion,
        template_id: null,
      };
      options.push(
        optionFromGeneration(selection, generateBrowserUa(read, selection, { engineVersion: engine.engineVersion })),
      );
    }
  }
  return { ok: true, options };
}

export interface AndroidCatalogDeviceOptions {
  deviceId: string;
  /** Presentation only: the catalog record's own brand + model. */
  deviceLabel: string;
  options: CatalogOption[];
}

export type AndroidCatalogOptionsResult =
  | { ok: true; devices: AndroidCatalogDeviceOptions[] }
  | { ok: false; error: string };

const ANDROID_BROWSER_LISTS: Record<string, string> = {
  chrome: "chromeAndroid",
  firefox: "firefoxAndroid",
  edge: "edgeAndroid",
  opera: "operaAndroid",
};

/** Every Android option the catalog offers (Phase 5.4.4.2): each
 *  catalog device × each catalog browser × each published version,
 *  judged SOLELY by the accepted generator against the actual
 *  installed engine descriptor — the same status rules as the desktop
 *  enumeration. An unknown engine fails the whole enumeration closed,
 *  exactly as on desktop. */
export function androidCatalogOptions(
  read: CatalogRead,
  engine: CatalogEngineResult,
): AndroidCatalogOptionsResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const devices = read.androidDevices();
  return {
    ok: true,
    devices: devices.map((device: any) => {
      const options: CatalogOption[] = [];
      for (const [browserId, listKey] of Object.entries(ANDROID_BROWSER_LISTS)) {
        const list = read.browserVersionList(listKey);
        const versions = Array.isArray(list) ? list : [];
        for (const browserVersion of versions) {
          const selection: UaSelection = {
            catalog_release_id: read.releaseId,
            platform: "android",
            device_id: device.id,
            browser_id: browserId,
            browser_version: String(browserVersion),
            template_id: null,
          };
          options.push(
            optionFromGeneration(selection, generateBrowserUa(read, selection, { engineVersion: engine.engineVersion })),
          );
        }
      }
      return {
        deviceId: String(device.id),
        deviceLabel: `${device.brand ?? ""} ${device.model ?? device.id}`.trim(),
        options,
      };
    }),
  };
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
  read: CatalogRead,
  selection: UaSelection,
  engine: CatalogEngineResult,
): UaGenerationResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const opts = { engineVersion: engine.engineVersion };
  return selection.template_id
    ? generateVerifiedAppUa(read, selection, opts)
    : generateBrowserUa(read, selection, opts);
}

export type CatalogBaselineVerification =
  | { state: "no-selection" }
  | { state: "verified" }
  | { state: "superseded" }
  | { state: "unverifiable"; error: string };

/** The three-way verification of a stored selection against the
 *  profile's CURRENT effective UA (Phase 5.4.3.2 correction — the
 *  outcomes are NOT equivalent and must never collapse into one
 *  boolean):
 *  - verified: the selection regenerates and byte-matches the UA;
 *  - superseded: regeneration succeeds but the UA differs — another
 *    operation (a complete preset) replaced the catalog UA;
 *  - unverifiable: derivation cannot be established at all — snapshot
 *    unavailable (including still loading), engine unknown, stale
 *    release, or generator rejection. */
export function verifyCatalogBaseline(
  read: CatalogRead | null,
  engine: CatalogEngineResult,
  cfg: UaConfig | null,
  currentUa: string,
): CatalogBaselineVerification {
  const selected = cfg?.selected;
  if (!selected) return { state: "no-selection" };
  if (!read) return { state: "unverifiable", error: "the bundled catalog is unavailable" };
  if (!engine.ok) return { state: "unverifiable", error: engine.error };
  const res = regenerateSelection(read, selected, engine);
  if (!res.ok) return { state: "unverifiable", error: res.error };
  return res.ua === currentUa ? { state: "verified" } : { state: "superseded" };
}

/** The baseline source a first hand edit captures — the actual
 *  provenance decision (Phase 5.4.3.2 correction):
 *  - verified → "catalog" (outranks a bound donor: a GPU-only pick
 *    never replaced the UA);
 *  - superseded / no-selection → the ordinary donor → stored →
 *    engine-default priority;
 *  - unverifiable → "catalog" as a GUARDED baseline. Failing closed
 *    here is the point: the profile carries a catalog selection whose
 *    derivation could not be checked (snapshot still loading, engine
 *    unknown, stale release), so the baseline is retained under the
 *    catalog label and Clear routes to the catalog path — which
 *    re-derives and byte-compares before restoring, and blocks while
 *    verification is unavailable. It must never fall through to
 *    donor/stored, whose generic token-alignment Clear would grant
 *    restoration privileges verification never established. */
export function uaEditBaseSource(input: {
  read: CatalogRead | null;
  engine: CatalogEngineResult;
  cfg: UaConfig | null;
  currentUa: string;
  donorBound: boolean;
  existingProfile: boolean;
}): UaOverrideBaseSource {
  const v = verifyCatalogBaseline(input.read, input.engine, input.cfg, input.currentUa);
  if (v.state === "verified" || v.state === "unverifiable") return "catalog";
  if (input.donorBound) return "donor";
  if (input.existingProfile) return "stored";
  return "engine-default";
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
  read: CatalogRead | null,
  engine: CatalogEngineResult,
): CatalogClearResult {
  const base = cfg?.override_base;
  if (!cfg?.custom_override || !base || base.source !== "catalog") {
    return { ok: false, error: "this override has no catalog baseline to restore" };
  }
  if (!cfg.selected) {
    return { ok: false, error: "the catalog selection is missing, so the baseline cannot be re-derived" };
  }
  if (!read) {
    return { ok: false, error: "the bundled catalog is unavailable, so the baseline cannot be re-derived" };
  }
  const res = regenerateSelection(read, cfg.selected, engine);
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

export type CatalogPresetGate = "open" | "match" | "mismatch" | "unresolved";
/** The bound-preset gate for a catalog pick (Phase 5.4.3 plan Q6,
 *  applied in the 5.4.3.3 UI): no bound preset → open; a bound preset
 *  whose OS matches the option's platform → match; a different OS →
 *  mismatch (the option stays disabled until the preset/OS controls
 *  match); a bound preset that cannot be resolved → unresolved, which
 *  fails closed. The preset's OS is read from its platform string
 *  through the validator's own normalizer, so "Win32" and "Windows"
 *  both mean windows. */
export function catalogPresetGate(input: {
  presetBound: boolean;
  presetPlatform?: string | null;
  optionPlatform: string;
}): CatalogPresetGate {
  if (!input.presetBound) return "open";
  if (!input.presetPlatform) return "unresolved";
  return normalizeOs(input.presetPlatform) === input.optionPlatform ? "match" : "mismatch";
}

/** Whether an option is the profile's current selection (Phase
 *  5.4.3.4): the FULL selection identity must match — including the
 *  catalog release. A selection recorded under an older release is
 *  not "current" for this release's option, so the user can re-apply
 *  the current entry (which also refreshes the recorded release).
 *  The device is part of the identity too (Phase 5.4.4.3): the same
 *  browser and version on a different Android device is a different
 *  selection. Desktop selections carry device_id null on both sides. */
export function catalogOptionIsCurrent(
  selected: UaSelection | null | undefined,
  option: CatalogOption,
): boolean {
  if (!selected || selected.template_id != null) return false;
  return (
    selected.catalog_release_id === option.selection.catalog_release_id &&
    selected.platform === option.platform &&
    (selected.device_id ?? null) === (option.selection.device_id ?? null) &&
    selected.browser_id === option.browserId &&
    selected.browser_version === option.browserVersion
  );
}
