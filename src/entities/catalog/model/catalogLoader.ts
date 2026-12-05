import { CATALOG_FILE_PATHS, CATALOG_RELEASE_ID, PINNED_CATALOG_FILES } from "./catalogSnapshot.ts";
import {
  validateDesktopSchema,
  validateDevicesSchema,
  validateManifestSchema,
  validateUaTemplatesSchema,
} from "./catalogSchema.ts";
import { canonicalizeJson, parseStrictJson } from "./catalogVerify.ts";

/** Bundled catalog loader (Phase 5.4.1). Pure and leaf-local — no DOM, no
 *  profile imports, no storage — so the repo's `node --test` unit runner can
 *  import it directly, like the other model leaves.
 *
 *  The loader takes the four snapshot files as raw bytes and either returns
 *  the whole validated snapshot or rejects it whole; there is no partial
 *  catalog. Validation order is deliberate:
 *    1. every artifact's size and SHA-256 match the manifest's own entries
 *       (a corrupt or truncated file fails here);
 *    2. the manifest and artifacts agree with each other — data versions,
 *       schema versions, and one catalog release ID across all four files —
 *       and every payload satisfies its canonical schema (the manifest and
 *       UA-template JSON Schemas, the device validator's error rules, and
 *       the desktop catalog's published structure, ported in
 *       catalogSchema.ts), with record IDs unique;
 *    3. all four files match the values pinned in the app build
 *       (`catalogSnapshot.ts`), so a coherent snapshot of the WRONG release
 *       is still rejected.
 *  The manifest's signing block is surfaced as metadata only: this release
 *  is unsigned, so a loaded snapshot is "release-bundled and
 *  integrity-checked", never signature-verified.
 *
 *  Unified extension (unified-catalog discovery update): a manifest
 *  may list one further artifact, uaCatalog (unified-catalog.json).
 *  The core validates it like the others (size, SHA-256, declared
 *  release/version agreement) and additionally recomputes the
 *  dataset's internal checksum, which the signed manifest entry
 *  binds. Presence is all-or-nothing in both directions, and the
 *  bundled path never carries one (the build pins reject any
 *  manifest whose bytes differ from the pinned bundled files). */

export interface CatalogFiles {
  manifest: Uint8Array;
  desktop: Uint8Array;
  devices: Uint8Array;
  uaTemplates: Uint8Array;
  /** The unified catalog dataset (unified-catalog discovery update).
   *  Present exactly when the snapshot's manifest lists the uaCatalog
   *  artifact; the validation core enforces that agreement both ways. */
  uaCatalog?: Uint8Array;
}

/** The one unified-dataset schema version this build understands.
 *  A uaCatalog artifact declaring any other schema version is
 *  rejected whole, however well-formed — support is extended by a
 *  new app build, never by the data. */
export const SUPPORTED_UA_CATALOG_SCHEMA_VERSION = 1;

export interface CatalogArtifactInfo {
  dataVersion: string;
  schemaVersion: number;
}

export interface CatalogSnapshot {
  releaseId: string;
  releaseSequence: number;
  /** The manifest's signing.status, verbatim (e.g. "unsigned"). Metadata
   *  only — never evidence of authentication in this phase. */
  signingStatus: string;
  artifacts: {
    desktop: CatalogArtifactInfo;
    devices: CatalogArtifactInfo;
    uaTemplates: CatalogArtifactInfo;
    /** Present only on a unified snapshot: the uaCatalog artifact's
     *  manifest info plus the dataset's own declared record counts. */
    uaCatalog?: CatalogArtifactInfo & {
      datasetChecksum: string;
      verifiedTemplates: number;
      candidateTemplates: number;
      deferredTemplates: number;
    };
  };
  counts: {
    androidDevices: number;
    iosDevices: number;
    templates: number;
    verifiedTemplates: number;
    candidateTemplates: number;
  };
  /** The parsed payloads, structurally validated, for future UI consumers. */
  desktop: any;
  devices: any;
  uaTemplates: any;
  /** The parsed unified dataset, present only on a unified snapshot.
   *  Stored and surfaced as data; nothing in this phase materializes
   *  templates from it. */
  unifiedCatalog?: any;
}

export type CatalogLoadResult =
  | { ok: true; snapshot: CatalogSnapshot }
  | { ok: false; error: string };

const fail = (error: string): CatalogLoadResult => ({ ok: false, error });

const isObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: any): boolean => typeof v === "string" && v !== "";
const isHex64 = (v: any): boolean => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);

/** SHA-256 as lowercase hex, or null when the platform crypto call itself
 *  fails — an explicit loader failure, never an escaped exception. */
async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  try {
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

function parseJson(bytes: Uint8Array, label: string): { value: any } | { error: string } {
  try {
    return { value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { error: `catalog: ${label} is not valid JSON` };
  }
}

interface ManifestArtifact {
  file: string;
  dataVersion: string;
  schemaVersion: number;
  sha256: string;
  sizeBytes: number;
}

interface ManifestUaCatalogArtifact extends ManifestArtifact {
  datasetChecksum: string;
}

interface Manifest {
  releaseId: string;
  releaseSequence: number;
  signingStatus: string;
  artifacts: Record<"desktop" | "devices" | "uaTemplates", ManifestArtifact> & {
    uaCatalog?: ManifestUaCatalogArtifact;
  };
}

function parseManifest(raw: any): Manifest | null {
  if (!isObj(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  if (!isNonEmptyStr(raw.catalogReleaseId)) return null;
  if (!Number.isInteger(raw.releaseSequence)) return null;
  if (!isObj(raw.signing) || typeof raw.signing.status !== "string") return null;
  if (!isObj(raw.artifacts)) return null;
  const artifacts = {} as Manifest["artifacts"];
  const expectedFiles = {
    desktop: "desktop-catalog.json",
    devices: "devices.json",
    uaTemplates: "ua_templates.json",
  } as const;
  for (const key of ["desktop", "devices", "uaTemplates"] as const) {
    const a = raw.artifacts[key];
    if (!isObj(a)) return null;
    if (a.file !== expectedFiles[key]) return null;
    if (!isNonEmptyStr(a.dataVersion)) return null;
    if (!Number.isInteger(a.schemaVersion)) return null;
    if (!isHex64(a.sha256)) return null;
    if (!Number.isInteger(a.sizeBytes) || a.sizeBytes <= 0) return null;
    artifacts[key] = {
      file: a.file,
      dataVersion: a.dataVersion,
      schemaVersion: a.schemaVersion,
      sha256: a.sha256,
      sizeBytes: a.sizeBytes,
    };
  }
  const ua = raw.artifacts.uaCatalog;
  if (ua !== undefined) {
    if (!isObj(ua)) return null;
    if (ua.file !== "unified-catalog.json") return null;
    if (!isNonEmptyStr(ua.dataVersion)) return null;
    if (!Number.isInteger(ua.schemaVersion)) return null;
    if (!isHex64(ua.sha256)) return null;
    if (!Number.isInteger(ua.sizeBytes) || ua.sizeBytes <= 0) return null;
    if (!isHex64(ua.datasetChecksum)) return null;
    artifacts.uaCatalog = {
      file: ua.file,
      dataVersion: ua.dataVersion,
      schemaVersion: ua.schemaVersion,
      sha256: ua.sha256,
      sizeBytes: ua.sizeBytes,
      datasetChecksum: ua.datasetChecksum,
    };
  }
  return {
    releaseId: raw.catalogReleaseId,
    releaseSequence: raw.releaseSequence,
    signingStatus: raw.signing.status,
    artifacts,
  };
}

/** Validate one artifact against its canonical schema; returns an error
 *  string or null. Template record-ID uniqueness is not expressible in the
 *  JSON Schema, so the loader checks it here (device-ID uniqueness is part
 *  of the ported device validator). */
function checkStructure(
  key: "desktop" | "devices" | "uaTemplates",
  value: any,
): string | null {
  if (key === "devices") return validateDevicesSchema(value);
  if (key === "desktop") return validateDesktopSchema(value);
  const schemaResult = validateUaTemplatesSchema(value);
  if (schemaResult) return schemaResult;
  const seen = new Set<string>();
  for (const r of value.records) {
    if (seen.has(r.id)) return `catalog: duplicate template id "${r.id}"`;
    seen.add(r.id);
  }
  return null;
}

/** The release ID an artifact declares for itself, wherever the file's own
 *  schema keeps it; null when absent. */
function declaredReleaseId(key: "desktop" | "devices" | "uaTemplates", value: any): string | null {
  if (!isObj(value)) return null;
  if (key === "devices") {
    return isObj(value.meta) && typeof value.meta.catalogReleaseId === "string"
      ? value.meta.catalogReleaseId
      : null;
  }
  return typeof value.catalogReleaseId === "string" ? value.catalogReleaseId : null;
}

function declaredDataVersion(key: "desktop" | "devices" | "uaTemplates", value: any): string | null {
  if (!isObj(value)) return null;
  if (key === "devices") {
    return isObj(value.meta) && typeof value.meta.dataVersion === "string" ? value.meta.dataVersion : null;
  }
  return typeof value.dataVersion === "string" ? value.dataVersion : null;
}

function declaredSchemaVersion(key: "desktop" | "devices" | "uaTemplates", value: any): number | null {
  if (!isObj(value)) return null;
  if (key === "devices") {
    return isObj(value.meta) && Number.isInteger(value.meta.schemaVersion) ? value.meta.schemaVersion : null;
  }
  if (key === "uaTemplates") {
    return Number.isInteger(value.uaTemplatesSchema) ? value.uaTemplatesSchema : null;
  }
  return Number.isInteger(value.schemaVersion) ? value.schemaVersion : null;
}

/** Validate the unified catalog dataset against its manifest entry
 *  (unified-catalog discovery update). Beyond the size/SHA-256 anchor
 *  every artifact gets, the dataset carries an INTERNAL checksum over
 *  its own canonical content (the spec §3.1 covered object: the
 *  dataset envelope fields plus all sections, the checksum itself
 *  excluded). The manifest entry binds that checksum under the
 *  release signature, so the dataset is accepted only when the
 *  recomputed checksum, the dataset's recorded checksum and the
 *  signed manifest entry all three agree — a tampered dataset fails
 *  here even if its file hash was recomputed into a forged manifest,
 *  because the manifest itself is signature-verified upstream. */
async function validateUnifiedCatalog(
  manifest: Manifest,
  entry: ManifestUaCatalogArtifact,
  bytes: Uint8Array,
): Promise<
  | {
      payload: any;
      verifiedTemplates: number;
      candidateTemplates: number;
      deferredTemplates: number;
    }
  | { error: string }
> {
  const bad = (error: string): { error: string } => ({ error });
  if (entry.schemaVersion !== SUPPORTED_UA_CATALOG_SCHEMA_VERSION) {
    return bad(
      `catalog: ${entry.file} schema version ${entry.schemaVersion} is not supported by this build`,
    );
  }
  if (bytes.length !== entry.sizeBytes) {
    return bad(`catalog: ${entry.file} size does not match the manifest`);
  }
  const digest = await sha256Hex(bytes);
  if (digest === null) return bad(`catalog: could not calculate the SHA-256 of ${entry.file}`);
  if (digest !== entry.sha256) {
    return bad(`catalog: ${entry.file} hash does not match the manifest`);
  }
  let root: any;
  try {
    root = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return bad(`catalog: ${entry.file} is not valid JSON`);
  }
  if (!isObj(root) || !isObj(root.dataset) || !isObj(root.sections)) {
    return bad(`catalog: ${entry.file} does not match the expected schema`);
  }
  const dataset = root.dataset;
  if (dataset.catalog_version !== manifest.releaseId) {
    return bad(`catalog: ${entry.file} belongs to a different catalog release`);
  }
  if (dataset.catalog_version !== entry.dataVersion) {
    return bad(`catalog: ${entry.file} data version does not match the manifest`);
  }
  if (dataset.schema_version !== entry.schemaVersion) {
    return bad(`catalog: ${entry.file} schema version does not match the manifest`);
  }
  const isCount = (v: any): boolean => Number.isInteger(v) && v >= 0;
  if (
    !isNonEmptyStr(dataset.generated_from) ||
    !isCount(dataset.verified_template_count) ||
    !isCount(dataset.candidate_count) ||
    !isCount(dataset.deferred_template_count) ||
    !isCount(dataset.total_known_combinations)
  ) {
    return bad(`catalog: ${entry.file} does not match the expected schema`);
  }
  const checksum = dataset.checksum;
  if (!isObj(checksum) || checksum.algorithm !== "SHA-256" || !isHex64(checksum.value)) {
    return bad(`catalog: ${entry.file} does not match the expected schema`);
  }
  if (entry.datasetChecksum !== checksum.value) {
    return bad(`catalog: ${entry.file} dataset checksum does not match the manifest`);
  }
  let recomputed: string | null;
  try {
    const covered = {
      catalog_version: dataset.catalog_version,
      schema_version: dataset.schema_version,
      generated_from: dataset.generated_from,
      verified_template_count: dataset.verified_template_count,
      candidate_count: dataset.candidate_count,
      deferred_template_count: dataset.deferred_template_count,
      total_known_combinations: dataset.total_known_combinations,
      sections: root.sections,
    };
    recomputed = await sha256Hex(new TextEncoder().encode(canonicalizeJson(covered)));
  } catch {
    recomputed = null;
  }
  if (recomputed === null) {
    return bad(`catalog: could not calculate the dataset checksum of ${entry.file}`);
  }
  if (recomputed !== checksum.value) {
    return bad(`catalog: ${entry.file} dataset checksum does not recompute`);
  }
  return {
    payload: root,
    verifiedTemplates: dataset.verified_template_count,
    candidateTemplates: dataset.candidate_count,
    deferredTemplates: dataset.deferred_template_count,
  };
}

/** The validation core (Phase 5.4.8.3 extraction): steps 1–2 of the
 *  header contract — internal consistency against the manifest's own
 *  artifact table, cross-file agreement, and canonical schemas. It
 *  deliberately does NOT apply the build pins (step 3): the bundled
 *  path adds them in loadCatalogSnapshot, while a remote snapshot's
 *  authority is its verified signature (Phase 5.4.8.1), whose manifest
 *  carries the same artifact table this core checks against. */
export async function validateCatalogSnapshot(files: Partial<CatalogFiles>): Promise<CatalogLoadResult> {
  const keys = ["manifest", "desktop", "devices", "uaTemplates"] as const;
  for (const key of keys) {
    if (!files[key] || files[key].length === 0) return fail(`catalog: missing artifact "${key}"`);
  }
  const bytes = files as CatalogFiles;

  const manifestJson = parseJson(bytes.manifest, "catalog-manifest.json");
  if ("error" in manifestJson) return fail(manifestJson.error);
  const manifestSchemaError = validateManifestSchema(manifestJson.value);
  if (manifestSchemaError) return fail(manifestSchemaError);
  const manifest = parseManifest(manifestJson.value);
  if (!manifest) return fail("catalog: manifest does not match the expected schema");

  const parsed = {} as Record<"desktop" | "devices" | "uaTemplates", any>;
  for (const key of ["desktop", "devices", "uaTemplates"] as const) {
    const entry = manifest.artifacts[key];
    // 1. Internal consistency: the bytes are exactly what the manifest says.
    if (bytes[key].length !== entry.sizeBytes) {
      return fail(`catalog: ${entry.file} size does not match the manifest`);
    }
    const digest = await sha256Hex(bytes[key]);
    if (digest === null) return fail(`catalog: could not calculate the SHA-256 of ${entry.file}`);
    if (digest !== entry.sha256) {
      return fail(`catalog: ${entry.file} hash does not match the manifest`);
    }
    const json = parseJson(bytes[key], entry.file);
    if ("error" in json) return fail(json.error);
    parsed[key] = json.value;
    // 2. Cross-file agreement and structure.
    if (declaredReleaseId(key, json.value) !== manifest.releaseId) {
      return fail(`catalog: ${entry.file} belongs to a different catalog release`);
    }
    if (declaredDataVersion(key, json.value) !== entry.dataVersion) {
      return fail(`catalog: ${entry.file} data version does not match the manifest`);
    }
    if (declaredSchemaVersion(key, json.value) !== entry.schemaVersion) {
      return fail(`catalog: ${entry.file} schema version does not match the manifest`);
    }
    const structureError = checkStructure(key, json.value);
    if (structureError) return fail(structureError);
  }

  // The unified artifact, when the manifest lists one: the manifest
  // and the supplied files must agree about its presence in BOTH
  // directions — a unified file the signed manifest does not list is
  // as much a rejection as a listed file that was not supplied.
  const uaEntry = manifest.artifacts.uaCatalog;
  if (uaEntry === undefined && files.uaCatalog !== undefined && files.uaCatalog.length > 0) {
    return fail("catalog: unified-catalog.json is present but the manifest does not list it");
  }
  let unified: Awaited<ReturnType<typeof validateUnifiedCatalog>> | undefined;
  if (uaEntry !== undefined) {
    if (!files.uaCatalog || files.uaCatalog.length === 0) {
      return fail(`catalog: missing artifact "uaCatalog"`);
    }
    unified = await validateUnifiedCatalog(manifest, uaEntry, files.uaCatalog);
    if ("error" in unified) return fail(unified.error);
  }

  const records = parsed.uaTemplates.records as any[];
  return {
    ok: true,
    snapshot: {
      releaseId: manifest.releaseId,
      releaseSequence: manifest.releaseSequence,
      signingStatus: manifest.signingStatus,
      artifacts: {
        desktop: {
          dataVersion: manifest.artifacts.desktop.dataVersion,
          schemaVersion: manifest.artifacts.desktop.schemaVersion,
        },
        devices: {
          dataVersion: manifest.artifacts.devices.dataVersion,
          schemaVersion: manifest.artifacts.devices.schemaVersion,
        },
        uaTemplates: {
          dataVersion: manifest.artifacts.uaTemplates.dataVersion,
          schemaVersion: manifest.artifacts.uaTemplates.schemaVersion,
        },
        ...(uaEntry !== undefined && unified !== undefined && !("error" in unified)
          ? {
              uaCatalog: {
                dataVersion: uaEntry.dataVersion,
                schemaVersion: uaEntry.schemaVersion,
                datasetChecksum: uaEntry.datasetChecksum,
                verifiedTemplates: unified.verifiedTemplates,
                candidateTemplates: unified.candidateTemplates,
                deferredTemplates: unified.deferredTemplates,
              },
            }
          : {}),
      },
      counts: {
        androidDevices: parsed.devices.android.length,
        iosDevices: parsed.devices.ios_emulation.length,
        templates: records.length,
        verifiedTemplates: records.filter((r) => r.status === "verified").length,
        candidateTemplates: records.filter((r) => r.status === "candidate").length,
      },
      desktop: parsed.desktop,
      devices: parsed.devices,
      uaTemplates: parsed.uaTemplates,
      ...(unified !== undefined && !("error" in unified)
        ? { unifiedCatalog: unified.payload }
        : {}),
    },
  };
}

/** The bundled path: the validation core plus step 3 of the header
 *  contract — the build pins. Behavior is exactly what it was before
 *  the extraction: a coherent snapshot of any other release, or any
 *  file differing from the pinned values, is rejected whole. */
export async function loadCatalogSnapshot(files: Partial<CatalogFiles>): Promise<CatalogLoadResult> {
  const validated = await validateCatalogSnapshot(files);
  if (!validated.ok) return validated;
  const bytes = files as CatalogFiles;
  const keys = ["manifest", "desktop", "devices", "uaTemplates"] as const;
  if (validated.snapshot.releaseId !== CATALOG_RELEASE_ID) {
    return fail(
      `catalog: bundled release is "${validated.snapshot.releaseId}", expected "${CATALOG_RELEASE_ID}"`,
    );
  }
  for (const key of keys) {
    const pin = PINNED_CATALOG_FILES[key];
    if (bytes[key].length !== pin.sizeBytes) {
      return fail(`catalog: ${key} does not match the values pinned in this build`);
    }
    const digest = await sha256Hex(bytes[key]);
    if (digest === null) return fail(`catalog: could not calculate the SHA-256 of ${key}`);
    if (digest !== pin.sha256) {
      return fail(`catalog: ${key} does not match the values pinned in this build`);
    }
  }
  return validated;
}

/** Fetch the bundled snapshot from the app's own packaged files (same-origin,
 *  works offline once installed) and validate it. Any fetch or validation
 *  failure rejects the whole snapshot. */
export async function fetchBundledCatalog(): Promise<CatalogLoadResult> {
  const keys = ["manifest", "desktop", "devices", "uaTemplates"] as const;
  const files: Partial<CatalogFiles> = {};
  for (const key of keys) {
    let res: Response;
    try {
      res = await fetch(CATALOG_FILE_PATHS[key]);
    } catch {
      return fail(`catalog: bundled file "${CATALOG_FILE_PATHS[key]}" could not be read`);
    }
    if (!res.ok) return fail(`catalog: bundled file "${CATALOG_FILE_PATHS[key]}" could not be read`);
    try {
      files[key] = new Uint8Array(await res.arrayBuffer());
    } catch {
      return fail(`catalog: bundled file "${CATALOG_FILE_PATHS[key]}" could not be read`);
    }
  }
  return loadCatalogSnapshot(files);
}
