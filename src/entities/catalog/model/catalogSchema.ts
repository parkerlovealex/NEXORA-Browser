/** Canonical catalog schema validation (Phase 5.4.1 correction). Pure
 *  TypeScript ports of the published catalog contracts — no dependencies:
 *    - the manifest JSON Schema (catalog/manifest.schema.json),
 *    - the UA templates JSON Schema (catalog/ua-templates.schema.json),
 *    - the device catalog validator's error rules (tools/validate_devices.py;
 *      its warnings — staged Android build gaps, empty market lists — are
 *      permitted states in the canonical validator and are NOT ported),
 *    - the desktop catalog's published structure (platforms → OS versions
 *      and browser version trains with engine compatibility), and
 *    - the engine-compatibility validator (tools/validate_engine_compatibility.py):
 *      compatibility objects in the desktop catalog and in the devices
 *      sidecar (meta.browserVersionCompatibility), including the preserved
 *      "unknown" state — an explicit unknown with a reason is valid and is
 *      never rejected for lacking metadata.
 *  Each validator returns a human-readable error string, or null when the
 *  payload satisfies the contract. Uniqueness of record IDs is not
 *  expressible in the JSON Schemas; where the canonical sources require it
 *  (devices) it is checked here, and the loader checks template IDs itself. */

const isObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: any): boolean => typeof v === "string" && v !== "";
const isPosInt = (v: any): boolean => Number.isInteger(v) && v > 0;
const hasOnlyKeys = (v: any, allowed: readonly string[]): boolean =>
  Object.keys(v).every((k) => allowed.includes(k));
const hasKeys = (v: any, required: readonly string[]): boolean =>
  required.every((k) => k in v);

const VERSION_VALUE_RE = /^\d{4}\.\d{2}\.\d{2}\.\d+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

function isVersionValue(v: any): boolean {
  if (typeof v !== "string" || !VERSION_VALUE_RE.test(v)) return false;
  const [y, m, d] = v.split(".").map(Number);
  return isCalendarDate(y, m, d);
}

const schemaError = (artifact: string, detail: string): string =>
  `catalog: ${artifact} fails schema validation: ${detail}`;

/* --------------------- engine compatibility objects -------------------- */

const COMPAT_FAMILIES = ["chromium", "gecko", "webkit"] as const;
const COMPAT_BASES = [
  "ua-major-equals-engine-major",
  "catalog-engine-mapping",
  "browser-is-engine",
  "platform-engine-webkit",
  "evidence",
] as const;

/** The canonical compatibility-object check: either the preserved unknown
 *  form ({status: "unknown", reason}) or a known form ({family, majors|null,
 *  basis}). Returns an error string or null. */
function checkCompatObject(
  value: any,
  where: string,
  bad: (d: string) => string,
): string | null {
  if (!isObj(value)) return bad(`${where}: compatibility must be an object`);
  if (value.status === "unknown") {
    if (typeof value.reason !== "string" || value.reason.trim() === "") {
      return bad(`${where}: unknown compatibility requires a reason`);
    }
    return null;
  }
  if (!COMPAT_FAMILIES.includes(value.family)) {
    return bad(`${where}: family must be chromium, gecko or webkit`);
  }
  if (value.majors !== null && value.majors !== undefined) {
    if (!Array.isArray(value.majors) || value.majors.length === 0 || !value.majors.every(isPosInt)) {
      return bad(`${where}: majors must be null or a non-empty list of positive integers`);
    }
  }
  if (!COMPAT_BASES.includes(value.basis)) return bad(`${where}: basis is not recognised`);
  return null;
}

/** The major component of a version string, or null when unparseable. */
function majorOf(version: any): number | null {
  if (typeof version !== "string") return null;
  const head = version.split(".")[0];
  return /^\d+$/.test(head) ? Number(head) : null;
}

/** Canonical equality: majors must be exactly [major]. */
function majorsEqual(majors: any, major: number | null): boolean {
  return Array.isArray(majors) && majors.length === 1 && majors[0] === major;
}

/* ------------------------------ manifest ------------------------------ */

const MANIFEST_KEYS = ["schemaVersion", "catalogReleaseId", "releaseSequence", "artifacts", "signing"] as const;
/** Phase 5.4.8 signed-release metadata: optional top-level fields the
 *  signing contract adds (the legacy bundled manifest carries neither
 *  and stays valid byte-for-byte). No other top-level fields exist. */
const MANIFEST_OPTIONAL_KEYS = ["releaseType", "breakingChanges"] as const;
const BREAKING_CHANGE_KEYS = ["removedDevices", "removedBrowserVersions", "removedTemplates"] as const;
const ARTIFACT_KEYS = ["desktop", "devices", "uaTemplates"] as const;
const ARTIFACT_ENTRY_KEYS = ["dataVersion", "schemaVersion", "file", "sha256", "sizeBytes"] as const;
/** Tier metadata (v2.3.0 Stage 1): an artifact entry may carry ONE
 *  extra field, `tier`, from a fixed vocabulary — the seq-6 signed
 *  manifest's groupedIndex entry carries tier "grouped-index", and
 *  the schema must recognize the field AS USED BY THAT MANIFEST
 *  (no new schema version; a signed manifest is never rewritten).
 *  Any other tier value, on any entry, is a schema error. */
const ARTIFACT_ENTRY_KEYS_WITH_TIER = [...ARTIFACT_ENTRY_KEYS, "tier"] as const;
const ARTIFACT_TIERS = ["grouped-index"] as const;
/** The unified catalog entry (unified-catalog discovery update): the
 *  one optional artifact beyond the legacy three. It carries one
 *  extra field — datasetChecksum, the unified dataset's internal
 *  checksum, which the loader recomputes from the dataset itself. */
const UA_CATALOG_ENTRY_KEYS = [...ARTIFACT_ENTRY_KEYS, "datasetChecksum"] as const;
const SIGNING_KEYS = ["status", "algorithm", "keyId", "signature", "note"] as const;

export function validateManifestSchema(raw: any): string | null {
  const bad = (d: string) => schemaError("catalog-manifest.json", d);
  if (!isObj(raw)) return bad("root must be an object");
  if (!hasKeys(raw, MANIFEST_KEYS)) return bad("a required top-level field is missing");
  if (!hasOnlyKeys(raw, [...MANIFEST_KEYS, ...MANIFEST_OPTIONAL_KEYS])) {
    return bad("an unexpected top-level field is present");
  }
  if (raw.schemaVersion !== 1) return bad("schemaVersion must be 1");
  if (!isVersionValue(raw.catalogReleaseId)) return bad("catalogReleaseId must be a YYYY.MM.DD.N version value");
  if (!Number.isInteger(raw.releaseSequence) || raw.releaseSequence < 1) {
    return bad("releaseSequence must be an integer >= 1");
  }
  if (!isObj(raw.artifacts)) return bad("artifacts must be an object");
  if (!hasKeys(raw.artifacts, ARTIFACT_KEYS)) return bad("artifacts must list desktop, devices and uaTemplates");
  if (!hasOnlyKeys(raw.artifacts, [...ARTIFACT_KEYS, "uaCatalog", "groupedIndex"])) return bad("an unexpected artifact entry is present");
  const checkTier = (a: any, key: string): string | null => {
    if (a.tier !== undefined && !ARTIFACT_TIERS.includes(a.tier)) {
      return bad(`artifacts.${key}.tier is not a recognised tier`);
    }
    return null;
  };
  for (const key of ARTIFACT_KEYS) {
    const a = raw.artifacts[key];
    if (!isObj(a)) return bad(`artifacts.${key} must be an object`);
    if (!hasKeys(a, ARTIFACT_ENTRY_KEYS)) return bad(`artifacts.${key} is missing a required field`);
    if (!hasOnlyKeys(a, ARTIFACT_ENTRY_KEYS_WITH_TIER)) return bad(`artifacts.${key} has an unexpected field`);
    const tierError = checkTier(a, key);
    if (tierError) return tierError;
    if (!isVersionValue(a.dataVersion)) return bad(`artifacts.${key}.dataVersion must be a YYYY.MM.DD.N version value`);
    if (!Number.isInteger(a.schemaVersion) || a.schemaVersion < 1) {
      return bad(`artifacts.${key}.schemaVersion must be an integer >= 1`);
    }
    if (typeof a.file !== "string" || !/\.json$/.test(a.file)) return bad(`artifacts.${key}.file must name a .json file`);
    if (typeof a.sha256 !== "string" || !SHA256_RE.test(a.sha256)) return bad(`artifacts.${key}.sha256 must be 64 lowercase hex characters`);
    if (!Number.isInteger(a.sizeBytes) || a.sizeBytes < 0) return bad(`artifacts.${key}.sizeBytes must be an integer >= 0`);
  }
  const ua = raw.artifacts.uaCatalog;
  if (ua !== undefined) {
    if (!isObj(ua)) return bad("artifacts.uaCatalog must be an object");
    if (!hasKeys(ua, UA_CATALOG_ENTRY_KEYS)) return bad("artifacts.uaCatalog is missing a required field");
    if (!hasOnlyKeys(ua, [...UA_CATALOG_ENTRY_KEYS, "tier"])) return bad("artifacts.uaCatalog has an unexpected field");
    const tierError = checkTier(ua, "uaCatalog");
    if (tierError) return tierError;
    if (!isVersionValue(ua.dataVersion)) return bad("artifacts.uaCatalog.dataVersion must be a YYYY.MM.DD.N version value");
    if (!Number.isInteger(ua.schemaVersion) || ua.schemaVersion < 1) {
      return bad("artifacts.uaCatalog.schemaVersion must be an integer >= 1");
    }
    if (ua.file !== "unified-catalog.json") return bad("artifacts.uaCatalog.file must name unified-catalog.json");
    if (typeof ua.sha256 !== "string" || !SHA256_RE.test(ua.sha256)) return bad("artifacts.uaCatalog.sha256 must be 64 lowercase hex characters");
    if (!Number.isInteger(ua.sizeBytes) || ua.sizeBytes < 0) return bad("artifacts.uaCatalog.sizeBytes must be an integer >= 0");
    if (typeof ua.datasetChecksum !== "string" || !SHA256_RE.test(ua.datasetChecksum)) {
      return bad("artifacts.uaCatalog.datasetChecksum must be 64 lowercase hex characters");
    }
  }
  // The Tier-2 grouped device index (v2.3.0 Stage 1): the second
  // optional artifact, recognized exactly as the seq-6 signed
  // manifest uses it — same five standard fields plus its tier.
  const gi = raw.artifacts.groupedIndex;
  if (gi !== undefined) {
    if (!isObj(gi)) return bad("artifacts.groupedIndex must be an object");
    if (!hasKeys(gi, ARTIFACT_ENTRY_KEYS)) return bad("artifacts.groupedIndex is missing a required field");
    if (!hasOnlyKeys(gi, ARTIFACT_ENTRY_KEYS_WITH_TIER)) return bad("artifacts.groupedIndex has an unexpected field");
    const tierError = checkTier(gi, "groupedIndex");
    if (tierError) return tierError;
    if (!isVersionValue(gi.dataVersion)) return bad("artifacts.groupedIndex.dataVersion must be a YYYY.MM.DD.N version value");
    if (!Number.isInteger(gi.schemaVersion) || gi.schemaVersion < 1) {
      return bad("artifacts.groupedIndex.schemaVersion must be an integer >= 1");
    }
    if (gi.file !== "devices.standard.json") return bad("artifacts.groupedIndex.file must name devices.standard.json");
    if (typeof gi.sha256 !== "string" || !SHA256_RE.test(gi.sha256)) return bad("artifacts.groupedIndex.sha256 must be 64 lowercase hex characters");
    if (!Number.isInteger(gi.sizeBytes) || gi.sizeBytes < 0) return bad("artifacts.groupedIndex.sizeBytes must be an integer >= 0");
  }
  const s = raw.signing;
  if (!isObj(s)) return bad("signing must be an object");
  if (!hasKeys(s, SIGNING_KEYS)) return bad("signing is missing a required field");
  if (!hasOnlyKeys(s, SIGNING_KEYS)) return bad("signing has an unexpected field");
  if (s.status !== "unsigned" && s.status !== "signed") return bad('signing.status must be "unsigned" or "signed"');
  for (const k of ["algorithm", "keyId", "signature"] as const) {
    if (s[k] !== null && typeof s[k] !== "string") return bad(`signing.${k} must be a string or null`);
  }
  if (typeof s.note !== "string") return bad("signing.note must be a string");
  // Signed-release metadata, held to the same semantic rules the
  // 5.4.8.1 verifier enforces — the schema and the verifier must
  // agree, and neither may weaken the other.
  const isStrArr = (v: any): boolean =>
    Array.isArray(v) && v.every((x) => typeof x === "string");
  const rt = raw.releaseType;
  if (rt !== undefined && rt !== "ordinary" && rt !== "removal-bearing") {
    return bad('releaseType must be "ordinary" or "removal-bearing"');
  }
  const bc = raw.breakingChanges;
  let removals = 0;
  if (bc !== undefined) {
    if (!isObj(bc)) return bad("breakingChanges must be an object");
    if (!hasOnlyKeys(bc, BREAKING_CHANGE_KEYS)) return bad("breakingChanges has an unexpected field");
    for (const k of BREAKING_CHANGE_KEYS) {
      if (bc[k] !== undefined && !isStrArr(bc[k])) {
        return bad(`breakingChanges.${k} must be an array of strings`);
      }
      if (Array.isArray(bc[k])) removals += bc[k].length;
    }
  }
  if (rt === "removal-bearing") {
    if (!isObj(bc)) return bad("a removal-bearing manifest must carry breakingChanges");
    for (const k of BREAKING_CHANGE_KEYS) {
      if (!isStrArr(bc[k])) return bad(`breakingChanges.${k} must be an array of strings`);
    }
    if (removals === 0) return bad("a removal-bearing manifest must list at least one removal");
  } else if (removals > 0) {
    return bad("an ordinary manifest must not list removals");
  }
  return null;
}

/* ------------------------------ devices ------------------------------- */

const DEVICE_VERSION_RE = /^\d+(?:\.\d+){0,3}$/;
const BUILD_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const isPositiveNumber = (v: any): boolean =>
  typeof v === "number" && Number.isFinite(v) && v > 0;

export function validateDevicesSchema(data: any): string | null {
  const bad = (d: string) => schemaError("devices.json", d);
  if (!isObj(data)) return bad("root must be an object");
  const meta = data.meta;
  if (!isObj(meta)) return bad("meta block missing or not an object");
  if (meta.schemaVersion !== 2) return bad("meta.schemaVersion must be 2");
  if (!isVersionValue(meta.dataVersion)) return bad("meta.dataVersion must be YYYY.MM.DD.N");
  if (meta.updatedAt != null) {
    if (typeof meta.updatedAt !== "string" || !DATE_RE.test(meta.updatedAt)) {
      return bad("meta.updatedAt must be YYYY-MM-DD");
    }
    const [y, m, d] = meta.updatedAt.split("-").map(Number);
    if (!isCalendarDate(y, m, d)) return bad("meta.updatedAt is not a real calendar date");
  }
  const chrome = isObj(meta.versions) ? meta.versions.chrome : undefined;
  if (typeof chrome !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(chrome)) {
    return bad("meta.versions.chrome must be a 4-part version");
  }
  // Engine-compatibility sidecar: it must cover exactly the versions listed
  // in meta.browserVersions — no missing entries, no extras — and every
  // entry must be a well-formed compatibility object (unknown allowed).
  const lists = meta.browserVersions;
  if (
    !isObj(lists) ||
    !Object.values(lists).every((v: any) => Array.isArray(v) && v.every((x: any) => typeof x === "string"))
  ) {
    return bad("meta.browserVersions must be an object of version lists");
  }
  const sidecar = meta.browserVersionCompatibility;
  if (!isObj(sidecar)) return bad("meta.browserVersionCompatibility is missing");
  const listKeys = Object.keys(lists);
  if (
    Object.keys(sidecar).length !== listKeys.length ||
    !listKeys.every((k) => k in sidecar)
  ) {
    return bad("meta.browserVersionCompatibility must list exactly the browserVersions lists");
  }
  for (const key of listKeys) {
    const mapping = sidecar[key];
    if (!isObj(mapping)) return bad(`meta.browserVersionCompatibility.${key} must be an object`);
    const versionSet = new Set(lists[key] as string[]);
    const mappedSet = new Set(Object.keys(mapping));
    if (versionSet.size !== mappedSet.size || [...versionSet].some((v) => !mappedSet.has(v))) {
      return bad(`meta.browserVersionCompatibility.${key} must cover exactly the listed versions`);
    }
    for (const version of versionSet) {
      const err = checkCompatObject(mapping[version], `browserVersionCompatibility ${key} ${version}`, bad);
      if (err) return err;
    }
  }

  const seen = new Set<string>();
  for (const section of ["android", "ios_emulation"] as const) {
    const rows = data[section];
    if (!Array.isArray(rows) || rows.length === 0) return bad(`section "${section}" missing or empty`);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!isObj(row)) return bad(`${section}[${i}] must be an object`);
      const rid = isNonEmptyStr(row.id) ? row.id : `${section}[${i}]`;
      if (!isNonEmptyStr(row.id) || row.id.trim() === "") return bad(`${section}[${i}]: id must be a non-empty string`);
      if (seen.has(row.id)) return bad(`duplicate device id: ${row.id}`);
      seen.add(row.id);
      for (const field of ["brand", "model", "uaModel", "gpu", "soc"] as const) {
        if (!isNonEmptyStr(row[field]) || (row[field] as string).trim() === "") {
          return bad(`${rid}: missing/invalid ${field}`);
        }
      }
      const display = row.display;
      if (!isObj(display)) return bad(`${rid}: display must be an object`);
      for (const field of ["w", "h"] as const) {
        if (!isPosInt(display[field])) return bad(`${rid}: display.${field} must be a positive integer`);
      }
      if (!isPositiveNumber(display.dpr)) return bad(`${rid}: display.dpr must be a positive number`);
      for (const field of ["ramGb", "storageGb"] as const) {
        const values = row[field];
        if (!Array.isArray(values) || values.length === 0 || !values.every(isPosInt)) {
          return bad(`${rid}: ${field} must be a non-empty list of positive integers`);
        }
        if (new Set(values).size !== values.length) return bad(`${rid}: ${field} contains duplicates`);
      }
      if (!isPosInt(row.cores)) return bad(`${rid}: cores must be a positive integer`);
      const osVersions = row.osVersions;
      if (!Array.isArray(osVersions) || osVersions.length === 0) {
        return bad(`${rid}: osVersions must be a non-empty list`);
      }
      for (const v of osVersions) {
        if (typeof v !== "string" || !DEVICE_VERSION_RE.test(v)) return bad(`${rid}: invalid OS version ${JSON.stringify(v)}`);
      }
      if (new Set(osVersions).size !== osVersions.length) return bad(`${rid}: osVersions contains duplicates`);
      const builds = row.builds ?? {};
      if (!isObj(builds)) return bad(`${rid}: builds must be an object`);
      for (const [osVersion, buildId] of Object.entries(builds)) {
        if (!osVersions.includes(osVersion)) return bad(`${rid}: builds key ${osVersion} not in osVersions`);
        if (typeof buildId !== "string" || !BUILD_RE.test(buildId)) return bad(`${rid}: invalid build ID ${JSON.stringify(buildId)}`);
      }
      if (section === "ios_emulation") {
        const missing = osVersions.filter((v: string) => !(v in builds));
        if (missing.length > 0) return bad(`${rid}: iOS build IDs missing for OS versions: ${missing.join(", ")}`);
      }
      const markets = row.markets;
      if (markets != null && !(Array.isArray(markets) && markets.length === 0)) {
        if (!Array.isArray(markets) || !markets.every((m: any) => typeof m === "string" && COUNTRY_RE.test(m))) {
          return bad(`${rid}: markets must be ISO-style two-letter uppercase codes`);
        }
        if (new Set(markets).size !== markets.length) return bad(`${rid}: markets contains duplicates`);
      }
    }
  }
  return null;
}

/* ---------------------------- ua templates ---------------------------- */

const TEMPLATE_KEYS = [
  "uaTemplatesSchema", "dataVersion", "updatedAt", "deviceCatalogVersion",
  "catalogReleaseId", "sourcePolicy", "coverage", "records", "sources",
] as const;
const RECORD_KEYS = [
  "id", "app", "platform", "status", "template", "source_format", "slots",
  "unresolved_slots", "review_notes", "schemaVersion", "evidence",
  "compatibility", "engine",
] as const;
const RECORD_REQUIRED = [
  "id", "app", "platform", "status", "template", "source_format", "slots",
  "unresolved_slots", "review_notes", "schemaVersion", "evidence",
] as const;
const RECORD_STATUSES = ["candidate", "pending", "verified", "outdated", "rejected"] as const;
const COVERAGE_STATES = ["verified", "candidate", "pending", "outdated", "rejected", "not-collected"] as const;
const EVIDENCE_KEYS = [
  "source_id", "kind", "quoted_text", "app_build", "app_version",
  "fetched_at", "observed", "observed_at", "source_ref", "source_url",
] as const;
const EVIDENCE_KINDS = [
  "observed-ua", "official-doc", "published-dataset-entry", "technical-reference", "candidate-script",
] as const;

function validateEvidenceItem(e: any, bad: (d: string) => string): string | null {
  if (!isObj(e)) return bad("an evidence item must be an object");
  if (!hasKeys(e, ["source_id", "kind", "quoted_text"])) return bad("an evidence item is missing a required field");
  if (!hasOnlyKeys(e, EVIDENCE_KEYS)) return bad("an evidence item has an unexpected field");
  if (!isNonEmptyStr(e.source_id)) return bad("evidence.source_id must be a non-empty string");
  if (!EVIDENCE_KINDS.includes(e.kind)) return bad("evidence.kind is not a recognised kind");
  if (!isNonEmptyStr(e.quoted_text)) return bad("evidence.quoted_text must be a non-empty string");
  for (const k of ["app_build", "app_version", "observed", "observed_at"] as const) {
    if (e[k] !== undefined && e[k] !== null && typeof e[k] !== "string") return bad(`evidence.${k} must be a string or null`);
  }
  if (e.fetched_at !== undefined && (typeof e.fetched_at !== "string" || !DATE_RE.test(e.fetched_at))) {
    return bad("evidence.fetched_at must be YYYY-MM-DD");
  }
  if (e.source_ref !== undefined && typeof e.source_ref !== "string") return bad("evidence.source_ref must be a string");
  if (e.source_url !== undefined && (typeof e.source_url !== "string" || !/^https:\/\//.test(e.source_url))) {
    return bad("evidence.source_url must be an https URL");
  }
  return null;
}

export function validateUaTemplatesSchema(data: any): string | null {
  const bad = (d: string) => schemaError("ua_templates.json", d);
  if (!isObj(data)) return bad("root must be an object");
  if (!hasKeys(data, TEMPLATE_KEYS)) return bad("a required top-level field is missing");
  if (!hasOnlyKeys(data, TEMPLATE_KEYS)) return bad("an unexpected top-level field is present");
  if (data.uaTemplatesSchema !== 1) return bad("uaTemplatesSchema must be 1");
  for (const k of ["dataVersion", "deviceCatalogVersion", "catalogReleaseId"] as const) {
    if (!isVersionValue(data[k])) return bad(`${k} must be a YYYY.MM.DD.N version value`);
  }
  if (typeof data.updatedAt !== "string" || !DATE_RE.test(data.updatedAt)) return bad("updatedAt must be YYYY-MM-DD");
  if (typeof data.sourcePolicy !== "string") return bad("sourcePolicy must be a string");

  if (!Array.isArray(data.coverage)) return bad("coverage must be an array");
  for (const row of data.coverage) {
    if (!isObj(row) || !hasKeys(row, ["app", "platforms"]) || !hasOnlyKeys(row, ["app", "platforms"])) {
      return bad("a coverage row must have exactly app and platforms");
    }
    if (!isNonEmptyStr(row.app)) return bad("a coverage row's app must be a non-empty string");
    const p = row.platforms;
    if (!isObj(p) || !hasKeys(p, ["android", "ios"]) || !hasOnlyKeys(p, ["android", "ios"])) {
      return bad("coverage platforms must have exactly android and ios");
    }
    for (const k of ["android", "ios"] as const) {
      if (!COVERAGE_STATES.includes(p[k])) return bad(`coverage state for ${row.app}/${k} is not recognised`);
    }
  }

  if (!Array.isArray(data.sources)) return bad("sources must be an array");
  for (const s of data.sources) {
    if (!isObj(s) || !hasKeys(s, ["sourceId", "name", "sourceUrl"])) return bad("a source is missing a required field");
    for (const k of ["sourceId", "name", "sourceUrl"] as const) {
      if (typeof s[k] !== "string") return bad(`source.${k} must be a string`);
    }
  }

  if (!Array.isArray(data.records)) return bad("records must be an array");
  for (const r of data.records) {
    if (!isObj(r)) return bad("a record must be an object");
    const rid = isNonEmptyStr(r.id) ? r.id : "(unknown record)";
    if (!hasKeys(r, RECORD_REQUIRED)) return bad(`${rid}: a required record field is missing`);
    if (!hasOnlyKeys(r, RECORD_KEYS)) return bad(`${rid}: a record has an unexpected field`);
    if (!isNonEmptyStr(r.id)) return bad("a record id must be a non-empty string");
    if (!isNonEmptyStr(r.app)) return bad(`${rid}: app must be a non-empty string`);
    if (r.platform !== "android" && r.platform !== "ios") return bad(`${rid}: platform must be android or ios`);
    if (!RECORD_STATUSES.includes(r.status)) return bad(`${rid}: status is not recognised`);
    if (r.schemaVersion !== 1) return bad(`${rid}: schemaVersion must be 1`);
    if (r.template !== null && typeof r.template !== "string") return bad(`${rid}: template must be a string or null`);
    if (r.source_format !== null && typeof r.source_format !== "string") return bad(`${rid}: source_format must be a string or null`);
    if (r.status === "verified") {
      if (!isNonEmptyStr(r.template)) return bad(`${rid}: a verified record must carry a template`);
      if (r.source_format !== null) return bad(`${rid}: a verified record must not carry a source_format`);
    }
    if (r.status === "candidate") {
      if (!isNonEmptyStr(r.source_format)) return bad(`${rid}: a candidate record must carry a source_format`);
      if (r.template !== null) return bad(`${rid}: a candidate record must not carry a template`);
    }
    if (!isObj(r.slots) || !Object.values(r.slots).every((v) => typeof v === "string")) {
      return bad(`${rid}: slots must be an object of strings`);
    }
    if (!Array.isArray(r.unresolved_slots) || !r.unresolved_slots.every((v: any) => typeof v === "string")) {
      return bad(`${rid}: unresolved_slots must be a list of strings`);
    }
    if (new Set(r.unresolved_slots).size !== r.unresolved_slots.length) return bad(`${rid}: unresolved_slots contains duplicates`);
    if (!Array.isArray(r.review_notes) || !r.review_notes.every((v: any) => typeof v === "string")) {
      return bad(`${rid}: review_notes must be a list of strings`);
    }
    if (!Array.isArray(r.evidence) || r.evidence.length === 0) return bad(`${rid}: evidence must be a non-empty list`);
    for (const e of r.evidence) {
      const err = validateEvidenceItem(e, bad);
      if (err) return err;
    }
    if (r.compatibility !== undefined) {
      const c = r.compatibility;
      if (!isObj(c) || !hasOnlyKeys(c, ["minOS", "maxOS", "notes"])) return bad(`${rid}: compatibility has an unexpected shape`);
      for (const k of ["minOS", "maxOS"] as const) {
        if (c[k] !== undefined && c[k] !== null && typeof c[k] !== "string") return bad(`${rid}: compatibility.${k} must be a string or null`);
      }
      if (c.notes !== undefined && typeof c.notes !== "string") return bad(`${rid}: compatibility.notes must be a string`);
    }
    if (r.engine !== undefined) {
      const e = r.engine;
      if (!isObj(e) || !hasKeys(e, ["family", "major", "basis", "evidenceRefs"]) || !hasOnlyKeys(e, ["family", "major", "basis", "evidenceRefs"])) {
        return bad(`${rid}: engine must have exactly family, major, basis and evidenceRefs`);
      }
      if (!["chromium", "gecko", "webkit"].includes(e.family)) return bad(`${rid}: engine.family is not recognised`);
      if (!isPosInt(e.major)) return bad(`${rid}: engine.major must be an integer >= 1`);
      if (e.basis !== "evidence") return bad(`${rid}: engine.basis must be "evidence"`);
      if (!Array.isArray(e.evidenceRefs) || e.evidenceRefs.length === 0 || !e.evidenceRefs.every(isNonEmptyStr)) {
        return bad(`${rid}: engine.evidenceRefs must be a non-empty list of strings`);
      }
    }
  }
  return null;
}

/* ------------------------------ desktop ------------------------------- */

const DESKTOP_FAMILY: Record<string, string> = {
  chrome: "chromium",
  edge: "chromium",
  opera: "chromium",
  firefox: "gecko",
  safari: "webkit",
};

export function validateDesktopSchema(data: any): string | null {
  const bad = (d: string) => schemaError("desktop-catalog.json", d);
  if (!isObj(data)) return bad("root must be an object");
  if (data.schemaVersion !== 1) return bad("schemaVersion must be 1");
  if (!isVersionValue(data.dataVersion)) return bad("dataVersion must be a YYYY.MM.DD.N version value");
  if (!isObj(data.platforms)) return bad("platforms must be an object");
  for (const plat of ["windows", "macos"] as const) {
    const p = data.platforms[plat];
    if (!isObj(p)) return bad(`platforms.${plat} must be an object`);
    if (!isNonEmptyStr(p.label)) return bad(`platforms.${plat}.label must be a non-empty string`);
    if (!Array.isArray(p.osVersions) || p.osVersions.length === 0) {
      return bad(`platforms.${plat}.osVersions must be a non-empty list`);
    }
    const osIds = new Set<string>();
    for (const os of p.osVersions) {
      if (!isObj(os) || !isNonEmptyStr(os.id) || !isNonEmptyStr(os.name)) {
        return bad(`platforms.${plat} has an OS version without id/name`);
      }
      if (osIds.has(os.id)) return bad(`platforms.${plat} has a duplicate OS version id "${os.id}"`);
      osIds.add(os.id);
    }
    if (!isObj(p.browsers) || Object.keys(p.browsers).length === 0) {
      return bad(`platforms.${plat}.browsers must be a non-empty object`);
    }
    for (const [browserId, browser] of Object.entries<any>(p.browsers)) {
      if (!isObj(browser) || !isNonEmptyStr(browser.label)) {
        return bad(`platforms.${plat}.browsers.${browserId} must carry a label`);
      }
      if (!Array.isArray(browser.versions) || browser.versions.length === 0) {
        return bad(`platforms.${plat}.browsers.${browserId}.versions must be a non-empty list`);
      }
      for (const v of browser.versions) {
        if (!isObj(v) || !isNonEmptyStr(v.uaVersion) || !isNonEmptyStr(v.releaseVersion) || !isNonEmptyStr(v.engineVersion)) {
          return bad(`platforms.${plat}.browsers.${browserId} has a version without uaVersion/releaseVersion/engineVersion`);
        }
        const ec = v.engineCompatibility;
        if (ec === undefined || ec === null) {
          return bad(`platforms.${plat}.browsers.${browserId} ${v.uaVersion} is missing engineCompatibility`);
        }
        const where = `platforms.${plat}.browsers.${browserId} ${v.uaVersion}`;
        const compatError = checkCompatObject(ec, where, bad);
        if (compatError) return compatError;
        if (isObj(ec) && ec.status !== "unknown") {
          const expectedFamily = DESKTOP_FAMILY[browserId];
          if (expectedFamily && ec.family !== expectedFamily) {
            return bad(`${where}: family must be ${expectedFamily} on desktop`);
          }
          if (ec.family === "chromium" && !majorsEqual(ec.majors, majorOf(v.engineVersion))) {
            return bad(`${where}: chromium majors must equal the entry's engineVersion major`);
          }
          if (ec.basis === "browser-is-engine" && !majorsEqual(ec.majors, majorOf(v.uaVersion))) {
            return bad(`${where}: browser-is-engine majors must equal the uaVersion major`);
          }
        }
      }
    }
  }
  return null;
}
