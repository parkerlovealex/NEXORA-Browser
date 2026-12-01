import type { CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import type { UaConfig, UaSelection } from "../model/types.ts";
import type { CatalogEngineResult } from "./catalogEngine.ts";
import { platformFieldsForOs } from "./platformFields.ts";
import { generateVerifiedAppUa } from "./uaGenerator.ts";
import type { CatalogOptionStatus, CatalogPickResult } from "./catalogPicker.ts";

/** Verified application template model (Phase 5.4.5.1). Pure and
 *  leaf-local, the sibling of the browser picker model: a validated
 *  bundled snapshot and the catalog engine descriptor go in; the
 *  application-template options and the form patch for a chosen option
 *  come out. No UI, no profile writes, no fetching.
 *
 *  The accepted generateVerifiedAppUa remains authoritative: every
 *  option's status is that function's own verdict for the record's
 *  selection — eligible (verified, generated, engine-compatible),
 *  rejected with the generator's exact reason (a verified record that
 *  cannot generate here), or not-applicable (a candidate record:
 *  candidates are never generated, so they can never be applied).
 *  This module contains no compatibility logic of its own, constructs
 *  no UA strings, and never rewrites a template's literal tokens. */

export interface AppTemplateOption {
  templateId: string;
  /** The catalog's application id ("facebook"). */
  app: string;
  /** The record's platform ("android"). */
  platform: string;
  selection: UaSelection;
  status: CatalogOptionStatus;
  /** The generated UA — present only for eligible options. */
  ua?: string;
  /** The generator's own reason, verbatim — present for not-applicable
   *  and rejected options. Never a locally invented explanation. */
  reason?: string;
}

export type AppTemplateOptionsResult =
  | { ok: true; options: AppTemplateOption[] }
  | { ok: false; error: string };

/** Enumerate the catalog's application template records, each judged by
 *  the authoritative generator at the actual engine descriptor. An
 *  unavailable engine fails the whole enumeration closed: compatibility
 *  cannot be established, so no option is offered. */
export function appTemplateOptions(
  snapshot: CatalogSnapshot,
  engine: CatalogEngineResult,
): AppTemplateOptionsResult {
  if (!engine.ok) return { ok: false, error: engine.error };
  const records = Array.isArray(snapshot.uaTemplates?.records) ? snapshot.uaTemplates.records : [];
  return {
    ok: true,
    options: records.map((record: any) => {
      const selection: UaSelection = {
        catalog_release_id: snapshot.releaseId,
        platform: typeof record.platform === "string" ? record.platform : null,
        device_id: null,
        browser_id: null,
        browser_version: null,
        template_id: String(record.id),
      };
      const generated = generateVerifiedAppUa(snapshot, selection, { engineVersion: engine.engineVersion });
      if (record.status !== "verified") {
        // Candidate (or any non-verified) record: never applicable. The
        // reason is the generator's own refusal for this selection.
        return {
          templateId: selection.template_id as string,
          app: String(record.app ?? ""),
          platform: selection.platform ?? "",
          selection,
          status: "not-applicable" as const,
          reason: generated.ok ? "this template is not verified" : generated.error,
        };
      }
      if (!generated.ok) {
        return {
          templateId: selection.template_id as string,
          app: String(record.app ?? ""),
          platform: selection.platform ?? "",
          selection,
          status: "rejected" as const,
          reason: generated.error,
        };
      }
      return {
        templateId: selection.template_id as string,
        app: String(record.app ?? ""),
        platform: selection.platform ?? "",
        selection,
        status: "eligible" as const,
        ua: generated.ua,
      };
    }),
  };
}

/** The form patch for applying a chosen template option. Provenance and
 *  refusal rules mirror the browser pick patch exactly (Phase 5.4.3.1
 *  amendments A and B): the existing config is updated, not replaced —
 *  its origin is preserved, the selection is set, custom_override
 *  cleared, and any obsolete override_base removed; a malformed stored
 *  configuration refuses. Only eligible options may be applied. The
 *  config mode for a template pick is "application". */
export function appTemplatePickPatch(
  current: { ua_config: UaConfig | null; ua_config_unparsed?: boolean },
  option: AppTemplateOption,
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
    current.ua_config ?? { schema_version: 1, mode: "application", selected: null, custom_override: false };
  const { override_base: _dropped, ...rest } = base;
  const fields = platformFieldsForOs(option.platform);
  if (!fields) return { ok: false, error: `no platform mapping is established for ${option.platform}` };
  return {
    ok: true,
    user_agent: option.ua,
    ua_config: { ...rest, mode: "application", selected: { ...option.selection }, custom_override: false },
    navigator_platform: fields.navigatorPlatform,
    client_hints_platform: fields.clientHintsPlatform,
  };
}

/** Whether a template option is the profile's current selection: the
 *  full identity must match — template, platform, and catalog release.
 *  A selection recorded under an older release is not "current" for
 *  this release's option, so the user can re-apply the current entry
 *  (which also refreshes the recorded release). */
export function appTemplateOptionIsCurrent(
  selected: UaSelection | null | undefined,
  option: AppTemplateOption,
): boolean {
  if (!selected || selected.template_id == null) return false;
  return (
    selected.catalog_release_id === option.selection.catalog_release_id &&
    selected.platform === option.platform &&
    selected.template_id === option.templateId
  );
}
