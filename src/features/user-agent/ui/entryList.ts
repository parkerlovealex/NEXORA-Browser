import type {
  CatalogRead,
  CatalogTemplateClassification,
} from "../../../entities/catalog/model/catalogRead.ts";
import {
  studioEntries,
  studioTemplateInputs,
  type UaStudioTemplateInputs,
} from "../model/uaStudio.ts";

/** User-Agent Studio interface view model (v2.3.0 Stage 3C).
 *  The pure presentation facts the Studio's components render:
 *  the platform list, one platform's entry rows, and whether the
 *  version fields still hold an entry's recorded set. Everything
 *  here reads through the accepted Stage 3B model and the
 *  CatalogRead facade — classification, fixtures and input facts
 *  are the catalog's own, never re-derived. */

export interface StudioPlatformOption {
  id: string;
  displayName: string;
}

/** The unified dataset's platforms, in dataset order, labelled by
 *  their own display names. */
export function studioPlatformOptions(read: CatalogRead): StudioPlatformOption[] {
  return (read.operatingSystems() ?? [])
    .filter((os: any) => typeof os?.id === "string")
    .map((os: any) => ({
      id: os.id as string,
      displayName: typeof os.display_name === "string" ? os.display_name : (os.id as string),
    }));
}

export interface StudioEntryRow {
  templateId: string;
  browserId: string | null;
  /** The browser definition's display name, or the raw browser
   *  id when the dataset records no definition for it. */
  browserName: string;
  classification: CatalogTemplateClassification;
  /** A verified row's recorded fixture browser version (its
   *  summary line); null for candidates and deferred entries,
   *  which carry no fixture. */
  fixtureBrowserVersion: string | null;
}

/** One platform's entries — verified, candidate and deferred
 *  alike — in dataset order. Every known entry is accounted for:
 *  candidates and deferred entries are rows here precisely so
 *  they can be shown, marked and disabled. */
export function studioEntryRows(read: CatalogRead, platformId: string): StudioEntryRow[] {
  const names = new Map<string, string>();
  for (const def of read.browserDefinitions() ?? []) {
    if (typeof def?.id === "string") {
      names.set(def.id, typeof def.display_name === "string" ? def.display_name : def.id);
    }
  }
  return studioEntries(read)
    .filter((entry) => entry.osId === platformId)
    .map((entry) => ({
      templateId: entry.templateId,
      browserId: entry.browserId,
      browserName:
        entry.browserId === null
          ? entry.templateId
          : (names.get(entry.browserId) ?? entry.browserId),
      classification: entry.classification,
      fixtureBrowserVersion:
        entry.classification === "verified"
          ? (studioTemplateInputs(read, entry.templateId)?.fixtureBrowserVersion ?? null)
          : null,
    }));
}

/** The name a result is listed under: the browser display name of
 *  the entry it was generated from. */
export function studioResultEntryName(read: CatalogRead, templateId: string): string {
  const entry = studioEntries(read).find((e) => e.templateId === templateId);
  if (!entry || entry.browserId === null) return templateId;
  const def = (read.browserDefinitions() ?? []).find((d: any) => d?.id === entry.browserId);
  return typeof def?.display_name === "string" ? def.display_name : entry.browserId;
}

/** A device row's label: brand and model, the profile picker's
 *  deviceLabel rule. */
export function studioDeviceLabel(device: any): string {
  return `${device?.brand ?? ""} ${device?.model ?? device?.id ?? ""}`.trim();
}

/** Whether the version fields differ from the entry's recorded
 *  set — the presentation twin of the model's Q1 flag (an empty
 *  OS-token field means the recorded token, the engine's own
 *  default, exactly as in the model's generate). */
export function studioVersionsAreCustom(
  inputs: UaStudioTemplateInputs,
  values: { browserVersion: string; engineVersion: string; osVersionToken: string },
): boolean {
  const effectiveToken = values.osVersionToken === "" ? inputs.recordedOsVersionToken : values.osVersionToken;
  return (
    values.browserVersion !== (inputs.fixtureBrowserVersion ?? "") ||
    values.engineVersion !== (inputs.fixtureEngineVersion ?? "") ||
    effectiveToken !== inputs.recordedOsVersionToken
  );
}
