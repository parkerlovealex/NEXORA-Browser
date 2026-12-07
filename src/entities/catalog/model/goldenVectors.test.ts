import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  parseManifestTable,
  validateCatalogSnapshot,
  type CatalogFiles,
  type CatalogSnapshot,
  type GroupedIndexAttestation,
} from "./catalogLoader.ts";
import { catalogRead, type CatalogRead } from "./catalogRead.ts";
import {
  generateUnifiedUa,
  resolveUnifiedMaterializationInputs,
  resolveUnifiedTemplate,
  type UnifiedVersionInputs,
} from "./unifiedEngine.ts";
import { generateBrowserUa } from "../../profile/lib/uaGenerator.ts";
import type { UaSelection } from "../../profile/model/types.ts";

/** Shared golden-vector corpus (v2.3.0 Stage 2D.4).
 *
 *  ONE canonical corpus, established independently of both
 *  implementations (signed catalog fixtures, the datasets' recorded
 *  classifications and exclusions, and hand mechanical substitution
 *  over the declared token sequences — never the output of either
 *  engine). The canonical home is parkerlovealex/NEXORA
 *  (tests/fixtures/golden-vectors.json); the copy consumed here
 *  (goldenVectors.fixtures.json, beside this suite) must be
 *  byte-identical: its SHA-256 is pinned below and verified before
 *  any vector runs. The website suite consumes the same bytes
 *  against the website engine.
 *
 *  Every vector produces exactly one recorded outcome — a match, a
 *  mismatch, or (for the corpus's one website-only vector) an
 *  explicit unsupported entry. Nothing is skipped silently.
 *  Mismatches fail this suite EXCEPT the divergences registered in
 *  KNOWN_DIVERGENCES: those are pre-existing, documented
 *  cross-implementation divergences in the Android Layer-2 device
 *  path, reported here — and in the Stage 2D.4 evidence — as open
 *  items for the acceptance gate, never silently fixed. A
 *  divergence that starts matching also fails the suite, so the
 *  registry must be updated deliberately when the gate rules on it.
 *
 *  Gating: like the other real-artifact suites, the corpus runs
 *  against the ACTUAL published snapshots, loaded through the
 *  production pipeline, and therefore needs NEXORA_REAL_CATALOG_DIR
 *  (the catalog-real-artifacts workflow populates it and runs this
 *  suite explicitly). Without the variable the tests register as
 *  skipped, so the ordinary unit run is unaffected. */

const REAL_DIR = process.env.NEXORA_REAL_CATALOG_DIR;
const skipReason: string | false =
  REAL_DIR === undefined ? "NEXORA_REAL_CATALOG_DIR is not set" : false;

function realTest(name: string, fn: () => Promise<void>): void {
  test(`golden-vectors: ${name}`, { skip: skipReason }, fn);
}

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

const CORPUS_SHA256 = "b30627a749637336775b3552bb21d7a025a5ce309a22242bd12a5baa66e2d6a3";
const corpusBytes = new Uint8Array(
  readFileSync(new URL("./goldenVectors.fixtures.json", import.meta.url)),
);
const corpus = JSON.parse(new TextDecoder().decode(corpusBytes));

const SEQ5 = "2026.12.05.1";
const SEQ6 = "2026.12.05.2";

const MANIFEST_SHA256: Record<string, string> = {
  [SEQ5]: "993cc457c6791e3f1034bd388799f203086d54aac8182a2a76d89aea46722f9d",
  [SEQ6]: "0909f5254a04826e04c8c97fea9932203ac8483ba2ffc0bab5db12521ce90ad8",
};
const GROUPED_SIZE = 68_926_996;
const GROUPED_SHA256 = "96ad0529366e41681980131d673bbc77acabaa05ef0c47ea12a547bcc6774519";
const GROUPED_DEVICE_COUNT = 92_864;

function readReal(...parts: string[]): Uint8Array {
  if (REAL_DIR === undefined) throw new Error("unreachable: the suite is skipped");
  return new Uint8Array(readFileSync(join(REAL_DIR, ...parts)));
}

async function loadRealSnapshot(releaseId: string): Promise<CatalogSnapshot> {
  const manifestBytes = readReal(releaseId, "catalog-manifest.json");
  assert.equal(sha256(manifestBytes), MANIFEST_SHA256[releaseId], `${releaseId}: manifest pin`);
  const table = parseManifestTable(JSON.parse(new TextDecoder().decode(manifestBytes)));
  assert.ok(table !== null, `${releaseId}: the real manifest's table must parse`);
  const files: CatalogFiles = {
    manifest: manifestBytes,
    desktop: readReal(releaseId, table.artifacts.desktop.file),
    devices: readReal(releaseId, table.artifacts.devices.file),
    uaTemplates: readReal(releaseId, table.artifacts.uaTemplates.file),
  };
  for (const entry of Object.values(table.artifacts)) {
    const bytes = readReal(releaseId, entry.file);
    assert.equal(bytes.length, entry.sizeBytes, `${releaseId}/${entry.file}: size vs signed manifest`);
    assert.equal(sha256(bytes), entry.sha256, `${releaseId}/${entry.file}: SHA-256 vs signed manifest`);
  }
  if (table.artifacts.uaCatalog !== undefined) {
    files.uaCatalog = readReal(releaseId, table.artifacts.uaCatalog.file);
  }
  if (table.artifacts.groupedIndex !== undefined) {
    const att = JSON.parse(
      new TextDecoder().decode(readReal("attestation-seq6.json")),
    ) as GroupedIndexAttestation;
    assert.equal(att.sizeBytes, GROUPED_SIZE, "attestation size vs the published pin");
    assert.equal(att.sha256, GROUPED_SHA256, "attestation SHA-256 vs the published pin");
    assert.equal(att.deviceCount, GROUPED_DEVICE_COUNT, "attestation device count");
    files.groupedIndex = att;
  }
  const res = await validateCatalogSnapshot(files);
  if (!res.ok) throw new Error(`${releaseId}: snapshot validation failed: ${res.error}`);
  return res.snapshot;
}

/** The corpus's normalized rejection vocabulary. Both suites map
 *  their engine's error text through the SAME ordered table; the
 *  comparison is by code, never by message text. */
function normalizeError(message: string): string {
  const rules: [RegExp, string][] = [
    [/is a candidate example/, "CANDIDATE_TEMPLATE"],
    [/is deferred/, "DEFERRED_TEMPLATE"],
    [/names an excluded record/, "EXCLUDED_RECORD"],
    [/excluded by the catalog/, "EXCLUDED_COMBINATION"],
    [/records no verified template for/, "NO_VERIFIED_TEMPLATE"],
    [/has no unified template/, "UNKNOWN_TEMPLATE"],
    [/records no version mapping/, "NO_VERSION_MAPPING"],
    [/only paired with browser version|records no browser\/engine version pairing/, "UNPAIRED_VERSION"],
    [/none was supplied/, "MISSING_VERSION_INPUT"],
    [/records no build for|has no recorded build for/, "MISSING_ANDROID_BUILD"],
    [/carries no unified dataset/, "NO_UNIFIED_DATASET"],
  ];
  for (const [pattern, code] of rules) {
    if (pattern.test(message)) return code;
  }
  return "UNNORMALIZED";
}

type Outcome =
  | { kind: "ok"; ua: string }
  | { kind: "rejected"; code: string; raw: string }
  | { kind: "unsupported"; note: string };

function toInputs(v: any): UnifiedVersionInputs {
  const inp: UnifiedVersionInputs = {};
  if (typeof v.inputs?.browser_version === "string") inp.browserVersion = v.inputs.browser_version;
  if (typeof v.inputs?.engine_version === "string") inp.engineVersion = v.inputs.engine_version;
  if (typeof v.inputs?.os_version_token === "string") inp.osVersionToken = v.inputs.os_version_token;
  return inp;
}

/** Apply a vector's dataset mutation to a deep copy of the snapshot
 *  (the loaded snapshot itself is never mutated). */
function mutatedRead(snapshot: CatalogSnapshot, v: any): CatalogRead {
  if (v.dataset_mutation?.remove_version_mapping_for) {
    const unified = JSON.parse(JSON.stringify(snapshot.unifiedCatalog));
    unified.sections.version_mappings = unified.sections.version_mappings.filter(
      (m: any) => m.template_id !== v.dataset_mutation.remove_version_mapping_for,
    );
    return catalogRead({ ...snapshot, unifiedCatalog: unified } as CatalogSnapshot);
  }
  return catalogRead(snapshot);
}

function runVector(snapshot: CatalogSnapshot, v: any): Outcome {
  const read = mutatedRead(snapshot, v);
  if (v.mode === "website-only") {
    return {
      kind: "unsupported",
      note: "website-only vector (WebView adapter extension, no unified template) — reported explicitly, never skipped",
    };
  }
  if (v.mode === "engine-template") {
    const res = generateUnifiedUa(read, v.template_id, toInputs(v));
    return res.ok ? { kind: "ok", ua: res.ua } : { kind: "rejected", code: normalizeError(res.error), raw: res.error };
  }
  if (v.mode === "engine-pair" || v.mode === "engine-pair-materialized") {
    const resolved = resolveUnifiedTemplate(read, v.os_id, v.browser_id);
    if (!resolved.ok) {
      return { kind: "rejected", code: normalizeError(resolved.error), raw: resolved.error };
    }
    let inputs = toInputs(v);
    if (v.mode === "engine-pair-materialized") {
      const mat = resolveUnifiedMaterializationInputs(read, resolved.template, v.inputs?.browser_version ?? "");
      if (!mat.ok) return { kind: "rejected", code: normalizeError(mat.error), raw: mat.error };
      inputs = { ...mat.inputs };
      if (typeof v.inputs?.os_version_token === "string") inputs.osVersionToken = v.inputs.os_version_token;
    }
    const res = generateUnifiedUa(read, resolved.template.id, inputs);
    return res.ok ? { kind: "ok", ua: res.ua } : { kind: "rejected", code: normalizeError(res.error), raw: res.error };
  }
  if (v.mode === "android-device") {
    let snap = snapshot;
    if (v.device_mutation?.strip_builds) {
      const devices = JSON.parse(JSON.stringify(snapshot.devices));
      const dev = devices.android.find((d: any) => d.id === v.device.device_id);
      dev.builds = {};
      dev.buildsRecent = [];
      snap = { ...snapshot, devices } as CatalogSnapshot;
    }
    const selection: UaSelection = {
      catalog_release_id: snapshot.releaseId,
      platform: "android",
      device_id: v.device.device_id,
      browser_id: v.browser_id,
      browser_version: v.inputs.browser_version,
      template_id: null,
    };
    const res = generateBrowserUa(catalogRead(snap), selection, {
      engineVersion: v.inputs.browser_version,
    });
    return res.ok ? { kind: "ok", ua: res.ua } : { kind: "rejected", code: normalizeError(res.error), raw: res.error };
  }
  return { kind: "unsupported", note: `unknown mode ${v.mode}` };
}

function matchesExpected(v: any, outcome: Outcome): boolean {
  if (v.expected.status === "ok") {
    return outcome.kind === "ok" && outcome.ua === v.expected.ua;
  }
  return outcome.kind === "rejected" && outcome.code === v.expected.code;
}

function describe(outcome: Outcome): string {
  if (outcome.kind === "ok") return `ok: ${outcome.ua}`;
  if (outcome.kind === "rejected") return `rejected[${outcome.code}]: ${outcome.raw}`;
  return `unsupported: ${outcome.note}`;
}

/** Registered cross-implementation divergences in the Android
 *  Layer-2 device path (see the Stage 2D.4 evidence for the full
 *  analysis; open items for the acceptance gate):
 *  - android-layer2-device / chrome: the website applies the unified
 *    template's declared reduced-major transformation to the Chrome
 *    token; the Windows device path (preserved legacy path of the
 *    same snapshot, Stage 2C) renders the catalog version verbatim.
 *  - android-layer2-candidate / edge: the website enforces unified
 *    eligibility in Layer 2 and rejects the candidate; the Windows
 *    device path generates the legacy EdgA form.
 *  Identified by (category, browser_id) so the registry covers both
 *  sequences. */
const KNOWN_DIVERGENCES: { category: string; browser_id: string; note: string }[] = [
  {
    category: "android-layer2-device",
    browser_id: "chrome",
    note: "Windows renders the catalog Chrome version verbatim; the corpus expectation applies tpl.android.chrome's declared reduced-major transformation",
  },
  {
    category: "android-layer2-candidate",
    browser_id: "edge",
    note: "Windows device path generates the legacy EdgA form; the corpus expectation enforces unified candidate eligibility (NO_VERIFIED_TEMPLATE)",
  },
];

function isKnownDivergence(v: any): boolean {
  return KNOWN_DIVERGENCES.some(
    (d) => d.category === v.category && d.browser_id === v.browser_id,
  );
}

test("golden-vectors: the corpus copy is byte-identical to the pinned canonical corpus", () => {
  assert.equal(sha256(corpusBytes), CORPUS_SHA256, "corpus SHA-256 pin");
  assert.equal(corpus.corpus, "nexora-golden-vectors");
  assert.ok(Array.isArray(corpus.vectors) && corpus.vectors.length > 0, "vectors present");
});

for (const releaseId of [SEQ5, SEQ6]) {
  realTest(`corpus against the published ${releaseId} snapshot`, async () => {
    const snapshot = await loadRealSnapshot(releaseId);
    const vectors = corpus.vectors.filter((v: any) => v.release_id === releaseId);
    assert.ok(vectors.length > 0, `${releaseId}: the corpus carries vectors for this release`);
    const mismatches: string[] = [];
    const divergences: string[] = [];
    let matched = 0;
    let unsupported = 0;
    for (const v of vectors) {
      assert.equal(v.data_revision, corpus.catalogs[String(v.sequence)].data_revision,
        `${v.id}: data revision agrees with the corpus catalog table`);
      const outcome = runVector(snapshot, v);
      if (outcome.kind === "unsupported") {
        unsupported++;
        console.log(`${v.id} [${v.category}] UNSUPPORTED — ${describe(outcome)}`);
        continue;
      }
      if (matchesExpected(v, outcome)) {
        matched++;
        console.log(`${v.id} [${v.category}] MATCH`);
      } else if (isKnownDivergence(v)) {
        divergences.push(v.id);
        console.log(`${v.id} [${v.category}] KNOWN DIVERGENCE — expected ${JSON.stringify(v.expected)}, got ${describe(outcome)}`);
      } else {
        mismatches.push(`${v.id} [${v.category}]: expected ${JSON.stringify(v.expected)}, got ${describe(outcome)}`);
        console.log(`${v.id} [${v.category}] MISMATCH — expected ${JSON.stringify(v.expected)}, got ${describe(outcome)}`);
      }
    }
    console.log(
      `${releaseId}: ${vectors.length} vectors — ${matched} matched, ${divergences.length} known divergences, ${unsupported} unsupported (website-only), ${mismatches.length} mismatches`,
    );
    assert.deepEqual(mismatches, [], `${releaseId}: unexplained mismatches`);
    const expectedDivergences = vectors.filter((v: any) => isKnownDivergence(v)).map((v: any) => v.id).sort();
    assert.deepEqual([...divergences].sort(), expectedDivergences,
      `${releaseId}: the divergence registry must name exactly the diverging vectors — a resolved or new divergence must update it deliberately`);
  });
}
