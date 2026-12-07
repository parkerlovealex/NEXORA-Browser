import type { CatalogSnapshot } from "./catalogLoader.ts";

/** CatalogRead — the single catalog-reading layer (v2.3.0 Stage 2A).
 *
 *  Every consumer read of catalog data goes through this facade.
 *  It wraps exactly ONE active verified snapshot — the snapshot the
 *  launch resolver produced from the current pointer (a remote
 *  snapshot re-verified end to end, the last-known-good pointer
 *  backup, or the pinned bundled catalog) — and every accessor
 *  resolves from that same snapshot object. Cross-sequence mixing
 *  is therefore impossible by construction: a facade holds one
 *  release, and the loader has already proven that release's parts
 *  belong together (every legacy artifact declares the manifest's
 *  release ID, and the unified dataset's embedded catalog_version
 *  must equal it). Whole-snapshot rollback and the resolver's
 *  fallback chain are respected automatically: they change WHICH
 *  snapshot is active, and the facade follows the active one.
 *
 *  Two data planes, kept apart:
 *   - The unified dataset (present on unified snapshots) is
 *     authoritative through this facade for OS and browser
 *     definitions, UA template selection data, ordered token
 *     sequences, browser/engine version bindings, platform tokens,
 *     template-specific version formatting, verified template
 *     provenance and fingerprint reference observations.
 *   - The legacy artifacts keep serving the read paths that exist
 *     today (desktop platforms, the Android device inventory, the
 *     legacy UA template records) — from the SAME snapshot, never
 *     from another release. A legacy-only snapshot (the bundled
 *     baseline, sequence 4) simply has no unified plane: the
 *     unified accessors return null, judged here once instead of
 *     per consumer.
 *
 *  The device inventory proper — the Tier-2 grouped index — is a
 *  separate catalog responsibility and stays native-side: this
 *  facade exposes only its snapshot metadata (presence and the
 *  attested device count), never device records.
 *
 *  Template classification is exposed exactly as the dataset
 *  records it: a ua_templates entry with scope_status "active" is
 *  verified, one with scope_status "deferred" is deferred, and a
 *  candidate_examples entry is a candidate. Nothing is promoted,
 *  hidden or re-judged here; eligibility enforcement is a later
 *  stage's concern, and generation keeps judging the legacy
 *  records exactly as it did before this facade existed. */

export type CatalogTemplateClassification = "verified" | "candidate" | "deferred";

export interface CatalogTemplateClassificationEntry {
  templateId: string;
  classification: CatalogTemplateClassification;
  osId: string | null;
  browserId: string | null;
}

export interface CatalogDatasetCounts {
  verified: number;
  candidate: number;
  deferred: number;
  totalKnownCombinations: number;
}

export interface CatalogReferenceObservations {
  webgl: any[];
  screen: any[];
  hardware: any[];
}

export interface CatalogRead {
  /** The active snapshot's release identity. Every accessor below
   *  resolves from this same release. */
  readonly releaseId: string;
  readonly releaseSequence: number;

  /* ---------------- legacy plane (today's read paths) --------- */

  /** One desktop platform object (its browsers record included),
   *  or null when the catalog carries no such platform. */
  desktopPlatform(platform: string): any | null;
  /** The platform's browsers record ({} when absent). */
  desktopBrowsers(platform: string): Record<string, any>;
  /** The Android device inventory of the devices artifact. */
  androidDevices(): any[];
  /** One Android device by catalog id, or null. */
  androidDevice(id: string | null | undefined): any | null;
  /** A browser-version list from the devices metadata, verbatim
   *  (undefined when the catalog records no such list). */
  browserVersionList(listKey: string): any;
  /** A browser-version compatibility entry from the devices
   *  metadata, verbatim (undefined when unrecorded). */
  browserVersionCompatibility(listKey: string, version: string): any;
  /** Resolve a dotted slot path (e.g. "meta.apps.facebook.version")
   *  against the devices artifact — the template slot source. */
  deviceSlotValue(path: string): unknown;
  /** The legacy UA template records. */
  uaTemplateRecords(): any[];
  /** One legacy UA template record by id, or null. */
  uaTemplateRecord(id: string | null | undefined): any | null;

  /* ---------------- unified plane ------------------------------ */

  /** Whether the active snapshot carries the unified dataset. */
  hasUnifiedDataset(): boolean;
  /** The unified dataset's own release identity (its embedded
   *  catalog_version), or null on a legacy-only snapshot. On a
   *  validated snapshot this always equals releaseId. */
  unifiedCatalogVersion(): string | null;
  /** The dataset envelope's declared template counts, or null on
   *  a legacy-only snapshot. */
  datasetCounts(): CatalogDatasetCounts | null;
  /** OS definitions (sections.operating_systems), or null. */
  operatingSystems(): any[] | null;
  /** Browser definitions (sections.browsers), or null. */
  browserDefinitions(): any[] | null;
  /** Platform tokens (sections.platform_tokens), or null. */
  platformTokens(): any[] | null;
  /** One platform token by id, or null. */
  platformToken(id: string): any | null;
  /** The unified template records (sections.ua_templates), or
   *  null. These carry the ordered token sequences, the platform
   *  token binding and the template-specific version formatting. */
  unifiedTemplates(): any[] | null;
  /** One unified template record by id, or null. */
  unifiedTemplate(id: string): any | null;
  /** The candidate examples (sections.candidate_examples), or
   *  null. Candidates are data, never generation input. */
  candidateExamples(): any[] | null;
  /** One candidate example by id, or null. */
  candidateExample(id: string): any | null;
  /** The version bindings for one template (sections
   *  .version_mappings): browser/engine version sources and their
   *  coupling, or null. */
  versionMapping(templateId: string): any | null;
  /** The ordered token sequence of one unified template, or null. */
  tokenSequence(templateId: string): any[] | null;
  /** The recorded provenance of one template or candidate, or
   *  null when the dataset records none under that id. */
  templateProvenance(id: string): any | null;
  /** The dataset's exclusion records (sections.exclusions), or
   *  null on a legacy-only snapshot. Exclusions are prohibitions,
   *  never generation input; the generation engine (Stage 2B)
   *  enforces them, so they are readable here as data. */
  exclusions(): any[] | null;
  /** The fingerprint reference observations (WebGL, screen and
   *  hardware reference sections), or null. */
  referenceObservations(): CatalogReferenceObservations | null;
  /** Every template's classification, exactly as the dataset
   *  records it — verified, candidate and deferred alike — or
   *  null on a legacy-only snapshot. */
  templateClassifications(): CatalogTemplateClassificationEntry[] | null;
  /** One template's classification, or null when the id is not a
   *  unified template or candidate (or there is no dataset). */
  templateClassification(id: string): CatalogTemplateClassification | null;

  /* ---------------- grouped index (metadata only) -------------- */

  /** Whether the active snapshot carries the Tier-2 grouped
   *  index. The index itself stays native-side; no device records
   *  are ever exposed here. */
  hasGroupedIndex(): boolean;
  /** The grouped index's attested device count, or null. */
  groupedIndexDeviceCount(): number | null;
}

const isObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);

/** Build the reading facade over one active verified snapshot.
 *  Pure: the snapshot is neither copied nor mutated, and every
 *  accessor reads from it directly, so a facade can never serve
 *  two releases at once. */
export function catalogRead(snapshot: CatalogSnapshot): CatalogRead {
  const unified: any = isObj(snapshot.unifiedCatalog) ? snapshot.unifiedCatalog : null;
  const sections: any = unified !== null && isObj(unified.sections) ? unified.sections : null;

  const sectionArray = (key: string): any[] | null =>
    sections !== null && Array.isArray(sections[key]) ? sections[key] : null;

  const findById = (list: any[] | null, id: string): any | null => {
    if (list === null) return null;
    const hit = list.find((e: any) => isObj(e) && e.id === id);
    return hit === undefined ? null : hit;
  };

  const classificationOf = (id: string): CatalogTemplateClassification | null => {
    const template = findById(sectionArray("ua_templates"), id);
    if (template !== null) {
      if (template.scope_status === "deferred") return "deferred";
      if (template.scope_status === "active") return "verified";
      return null;
    }
    if (findById(sectionArray("candidate_examples"), id) !== null) return "candidate";
    return null;
  };

  return {
    releaseId: snapshot.releaseId,
    releaseSequence: snapshot.releaseSequence,

    desktopPlatform: (platform: string) => {
      const p = snapshot.desktop?.platforms?.[platform];
      return p === undefined ? null : p;
    },
    desktopBrowsers: (platform: string) => {
      const browsers = snapshot.desktop?.platforms?.[platform]?.browsers;
      return isObj(browsers) ? browsers : {};
    },
    androidDevices: () =>
      Array.isArray(snapshot.devices?.android) ? snapshot.devices.android : [],
    androidDevice: (id: string | null | undefined) => {
      if (!Array.isArray(snapshot.devices?.android)) return null;
      const hit = snapshot.devices.android.find((d: any) => d.id === id);
      return hit === undefined ? null : hit;
    },
    browserVersionList: (listKey: string) => snapshot.devices?.meta?.browserVersions?.[listKey],
    browserVersionCompatibility: (listKey: string, version: string) =>
      snapshot.devices?.meta?.browserVersionCompatibility?.[listKey]?.[version],
    deviceSlotValue: (path: string) => {
      let value: any = snapshot.devices;
      for (const part of path.split(".")) {
        value = value?.[part];
      }
      return value;
    },
    uaTemplateRecords: () =>
      Array.isArray(snapshot.uaTemplates?.records) ? snapshot.uaTemplates.records : [],
    uaTemplateRecord: (id: string | null | undefined) => {
      if (!Array.isArray(snapshot.uaTemplates?.records)) return null;
      const hit = snapshot.uaTemplates.records.find((r: any) => r.id === id);
      return hit === undefined ? null : hit;
    },

    hasUnifiedDataset: () => sections !== null,
    unifiedCatalogVersion: () =>
      unified !== null && typeof unified.dataset?.catalog_version === "string"
        ? unified.dataset.catalog_version
        : null,
    datasetCounts: () => {
      if (unified === null || !isObj(unified.dataset)) return null;
      const d = unified.dataset;
      const counts = [d.verified_template_count, d.candidate_count, d.deferred_template_count, d.total_known_combinations];
      if (!counts.every((n: any) => Number.isInteger(n) && n >= 0)) return null;
      return {
        verified: d.verified_template_count,
        candidate: d.candidate_count,
        deferred: d.deferred_template_count,
        totalKnownCombinations: d.total_known_combinations,
      };
    },
    operatingSystems: () => sectionArray("operating_systems"),
    browserDefinitions: () => sectionArray("browsers"),
    platformTokens: () => sectionArray("platform_tokens"),
    platformToken: (id: string) => findById(sectionArray("platform_tokens"), id),
    unifiedTemplates: () => sectionArray("ua_templates"),
    unifiedTemplate: (id: string) => findById(sectionArray("ua_templates"), id),
    candidateExamples: () => sectionArray("candidate_examples"),
    candidateExample: (id: string) => findById(sectionArray("candidate_examples"), id),
    versionMapping: (templateId: string) => {
      const list = sectionArray("version_mappings");
      if (list === null) return null;
      const hit = list.find((e: any) => isObj(e) && e.template_id === templateId);
      return hit === undefined ? null : hit;
    },
    tokenSequence: (templateId: string) => {
      const template = findById(sectionArray("ua_templates"), templateId);
      return template !== null && Array.isArray(template.token_sequence)
        ? template.token_sequence
        : null;
    },
    templateProvenance: (id: string) => {
      const record =
        findById(sectionArray("ua_templates"), id) ?? findById(sectionArray("candidate_examples"), id);
      if (record === null) return null;
      return record.provenance === undefined ? null : record.provenance;
    },
    exclusions: () => sectionArray("exclusions"),
    referenceObservations: () => {
      if (sections === null) return null;
      const webgl = sectionArray("webgl_references");
      const screen = sectionArray("screen_references");
      const hardware = sectionArray("hardware_references");
      if (webgl === null || screen === null || hardware === null) return null;
      return { webgl, screen, hardware };
    },
    templateClassifications: () => {
      if (sections === null) return null;
      const entries: CatalogTemplateClassificationEntry[] = [];
      for (const t of sectionArray("ua_templates") ?? []) {
        if (!isObj(t) || typeof t.id !== "string") continue;
        const classification = classificationOf(t.id);
        if (classification === null) continue;
        entries.push({
          templateId: t.id,
          classification,
          osId: typeof t.os_id === "string" ? t.os_id : null,
          browserId: typeof t.browser_id === "string" ? t.browser_id : null,
        });
      }
      for (const c of sectionArray("candidate_examples") ?? []) {
        if (!isObj(c) || typeof c.id !== "string") continue;
        entries.push({
          templateId: c.id,
          classification: "candidate",
          osId: typeof c.os_id === "string" ? c.os_id : null,
          browserId: typeof c.browser_id === "string" ? c.browser_id : null,
        });
      }
      return entries;
    },
    templateClassification: (id: string) => (sections === null ? null : classificationOf(id)),

    hasGroupedIndex: () => snapshot.artifacts.groupedIndex !== undefined,
    groupedIndexDeviceCount: () => snapshot.artifacts.groupedIndex?.deviceCount ?? null,
  };
}
