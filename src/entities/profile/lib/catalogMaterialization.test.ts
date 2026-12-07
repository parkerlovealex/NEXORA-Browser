import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadCatalogSnapshot, type CatalogFiles, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import {
  appTemplateOptionIsCurrent, appTemplateOptions, appTemplatePickPatch, type AppTemplateOption,
} from "./catalogTemplates.ts";
import { regenerateSelection, verifyCatalogBaseline } from "./catalogPicker.ts";
import { generateVerifiedAppUa } from "./uaGenerator.ts";
import { parseUaConfig } from "../model/uaConfig.ts";
import type { UaSelection } from "../model/types.ts";

// The form module's graph uses the app's extensionless and directory
// import specifiers, which Vite resolves but `node --test` cannot, and
// one graph member (shared/i18n) imports its locale JSON without the
// import attribute node ESM requires. Same test-file plumbing as
// presetSerialization.test.ts; no app file changes.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/.test(specifier)) {
        for (const cand of [`${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.tsx`, `${specifier}/index.tsx`]) {
          try {
            return nextResolve(cand, context);
          } catch { /* try the next shape */ }
        }
      }
      throw e;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { toStored, fromStored } = await import("../model/form.ts");

/** Phase 4.3c.7, Item 3 — the template materialization boundary
 *  (Phase 5.4.2, decision B01: verified templates only).
 *
 *  The materialization path, traced: the editor's template field
 *  (AppTemplateUaField) enumerates options through appTemplateOptions
 *  — each judged by the authoritative generateVerifiedAppUa — and
 *  applies a chosen one through appTemplatePickPatch; the save then
 *  serializes through toStored and the Rust write boundary re-derives
 *  the selection (crates/ua-validation check_catalog). A stored
 *  selection is likewise only ever re-derived through
 *  regenerateSelection / verifyCatalogBaseline.
 *
 *  What the existing suites already prove (not duplicated here):
 *  catalogTemplates.test.ts — enumeration over the real snapshot (1
 *  eligible, 11 not-applicable), candidate OPTIONS carry the
 *  generator's reason and the pick patch refuses each option object,
 *  the verified patch's fields and provenance rules;
 *  uaGenerator.test.ts — the shared golden fixtures, including ONE
 *  candidate (instagram) refused by the generator, and the verified
 *  template's generation at matching/mismatching engines;
 *  catalogEvolution.test.ts — template profiles across catalog
 *  releases; the Rust catalog_fixtures.rs — check_catalog refuses ONE
 *  candidate selection (instagram) at the write boundary.
 *
 *  The gap this file closes: every one of the 11 candidates refused
 *  at the generator addressed DIRECTLY by id (and through the
 *  regeneration route), every candidate classified fail-closed by
 *  baseline verification even when the profile's UA is the candidate's
 *  own template text, a candidate pick attempted through the full
 *  editor flow leaving the stored profile byte-identical to the
 *  no-pick control, and the verified template materialized through
 *  that same full flow into a complete stored profile compared
 *  byte-for-byte — then re-opened and verified against its baseline.
 *
 *  Audited expectations behind the fixture (read from the code, then
 *  confirmed against the output): the pick does not touch the
 *  fingerprint preset, so toStored builds on the stored profile (the
 *  keep path) — screen, window, webgl, noise seeds and profile-owned
 *  _meta survive; the patch's UA and platform mappings land
 *  (navigator.platform "Linux armv8l", client_hints.platform
 *  "Android" on the existing hints object); navigator.platform_version
 *  keeps the stored value because a template patch carries no platform
 *  version; the config's origin survives, its override is cleared and
 *  its override_base is removed by the patch. */

const readBundled = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

async function realSnapshot(): Promise<CatalogSnapshot> {
  const files: CatalogFiles = {
    manifest: readBundled("catalog-manifest.json"),
    desktop: readBundled("desktop-catalog.json"),
    devices: readBundled("devices.json"),
    uaTemplates: readBundled("ua_templates.json"),
  };
  const res = await loadCatalogSnapshot(files);
  if (!res.ok) throw new Error(res.error);
  return res.snapshot;
}

const engine158 = catalogEngineVersion({ engine_version: "158.0.8127.36" });
const VERIFIED_ID = "facebook-android-fb4a-observed-2026-v1";
const FACEBOOK_UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/588.0.0.42.55;IABMV/1;]";
/** The 11 candidate records of the bundled catalog, in record order. */
const CANDIDATE_IDS = [
  "facebook-android-appua-kt-v1",
  "facebook-android-motorola-script-v1",
  "facebook-android-samsung-script-v1",
  "facebook-ios-appua-kt-v1",
  "facebook-ios-script-v1",
  "instagram-android-appua-kt-v1",
  "instagram-android-motorola-script-v1",
  "instagram-android-samsung-script-v1",
  "instagram-ios-appua-kt-v1",
  "instagram-ios-script-v1",
  "messenger-android-appua-kt-v1",
];
const notVerifiedError = (id: string): string =>
  `template "${id}" is not verified (status: candidate); candidate templates are never generated`;

const fixturePath = new URL("./template-materialization-fixtures.json", import.meta.url);
const loadFixture = (): any => JSON.parse(readFileSync(fixturePath, "utf8"));
const fixture = loadFixture();
const clone = (x: any) => JSON.parse(JSON.stringify(x));

function selectionFor(snapshot: CatalogSnapshot, record: any): UaSelection {
  return {
    catalog_release_id: snapshot.releaseId,
    platform: typeof record.platform === "string" ? record.platform : null,
    device_id: null,
    browser_id: null,
    browser_version: null,
    template_id: String(record.id),
  };
}

function candidateRecords(snapshot: CatalogSnapshot): any[] {
  return (snapshot.uaTemplates?.records ?? []).filter((r: any) => r.status !== "verified");
}

/** The editor flow, end to end, exactly as AppTemplateUaField.apply +
 *  saveProfile perform it: the pick patch is attempted against the
 *  form's parsed config; only a successful patch is written into the
 *  form; the save serializes through the real toStored on the keep
 *  path (the profile's own library entry, the stored profile as prev). */
function applyAndStore(option: AppTemplateOption): { patch: any; form: any; stored: any } {
  const form = fromStored(clone(fixture.prev));
  const patch = appTemplatePickPatch(
    { ua_config: form.ua_config, ua_config_unparsed: form.ua_config_unparsed },
    option,
  );
  if (!patch.ok) return { patch, form, stored: null };
  form.user_agent = patch.user_agent;
  form.ua_config = patch.ua_config;
  form.navigator_platform = patch.navigator_platform;
  form.client_hints_platform = patch.client_hints_platform;
  return { patch, form, stored: toStored(form, clone(fixture.lib), clone(fixture.prev)) };
}

async function facebookOption(): Promise<AppTemplateOption> {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("enumeration failed");
  const hit = res.options.find((o) => o.templateId === VERIFIED_ID);
  assert.ok(hit, "the verified Facebook template is enumerated");
  return hit;
}

/** Exact serialized agreement: same fields, same values, same order —
 *  at the top level and inside every nested block the format defines. */
function assertSerializedExact(actual: any, expected: any, what: string) {
  assert.deepEqual(actual, expected, `${what}: field presence or values differ`);
  assert.equal(
    JSON.stringify(actual),
    JSON.stringify(expected),
    `${what}: serialized representation differs (field order or values)`,
  );
  for (const block of ["_meta", "navigator", "client_hints", "screen", "noise", "ua_config"] as const) {
    if (expected[block]) {
      assert.deepEqual(Object.keys(actual[block]), Object.keys(expected[block]), `${what}: key order inside ${block} differs`);
    }
  }
  if (expected.ua_config?.selected) {
    assert.deepEqual(
      Object.keys(actual.ua_config.selected),
      Object.keys(expected.ua_config.selected),
      `${what}: key order inside ua_config.selected differs`,
    );
  }
}

test("the bundled catalog carries exactly the 11 known candidates and the one verified record", async () => {
  const snapshot = await realSnapshot();
  assert.deepEqual(candidateRecords(snapshot).map((r: any) => String(r.id)), CANDIDATE_IDS);
  const verified = (snapshot.uaTemplates?.records ?? []).filter((r: any) => r.status === "verified");
  assert.deepEqual(verified.map((r: any) => String(r.id)), [VERIFIED_ID]);
});

test("A1: every candidate is refused by the authoritative generator, addressed directly by id", async () => {
  const snapshot = await realSnapshot();
  for (const record of candidateRecords(snapshot)) {
    const id = String(record.id);
    const selection = selectionFor(snapshot, record);
    const direct = generateVerifiedAppUa(catalogRead(snapshot), selection, { engineVersion: "158.0.8127.36" });
    assert.equal(direct.ok, false, `${id}: a candidate must never generate`);
    if (!direct.ok) assert.equal(direct.error, notVerifiedError(id), `${id}: the refusal is the not-verified rule itself`);
    // The status gate precedes the engine gate: an unknown engine
    // cannot soften the refusal into a different outcome.
    const noEngine = generateVerifiedAppUa(catalogRead(snapshot), selection, { engineVersion: null });
    assert.equal(noEngine.ok, false, `${id}: refused with an unknown engine too`);
    if (!noEngine.ok) assert.equal(noEngine.error, notVerifiedError(id));
    // The regeneration route (baseline verification and Clear) refuses
    // the same selection with the same error — no second path in.
    const regen = regenerateSelection(catalogRead(snapshot), selection, engine158);
    assert.equal(regen.ok, false, `${id}: regeneration refuses the candidate`);
    if (!regen.ok) assert.equal(regen.error, notVerifiedError(id));
  }
});

test("A2: a stored profile naming any candidate classifies unverifiable — never verified", async () => {
  const snapshot = await realSnapshot();
  for (const record of candidateRecords(snapshot)) {
    const id = String(record.id);
    const cfg = {
      schema_version: 1,
      mode: "application" as const,
      selected: selectionFor(snapshot, record),
      custom_override: false,
    };
    // Even when the profile's UA is the candidate record's own literal
    // template text, derivation fails at the status gate, so the
    // classification is unverifiable (fail-closed), never verified.
    const ua = typeof record.template === "string" ? record.template : "";
    const verdict = verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg as any, ua);
    assert.equal(verdict.state, "unverifiable", `${id}: got ${verdict.state}`);
    if (verdict.state === "unverifiable") assert.equal(verdict.error, notVerifiedError(id));
  }
});

test("A3: a candidate pick attempted through the full editor flow leaves no trace in the stored profile", async () => {
  const snapshot = await realSnapshot();
  const res = appTemplateOptions(catalogRead(snapshot), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const candidates = res.options.filter((o) => o.status === "not-applicable");
  assert.equal(candidates.length, 11);
  for (const option of candidates) {
    const { patch, form, stored } = applyAndStore(option);
    assert.equal(patch.ok, false, `${option.templateId}: the pick is refused`);
    if (!patch.ok) assert.equal(patch.error, notVerifiedError(option.templateId));
    assert.equal(stored, null, `${option.templateId}: the refused pick produces no stored profile`);
    // The editor would save the untouched form; that save must be the
    // no-pick control byte-for-byte — the profile's own UA and its
    // override-carrying config (override_base included) survive.
    const resaved = toStored(form, clone(fixture.lib), clone(fixture.prev));
    assertSerializedExact(resaved, fixture.controlExpect, `${option.templateId}: untouched re-save`);
    assert.equal(resaved.navigator.user_agent, fixture.prev.navigator.user_agent);
    assert.deepEqual(resaved.ua_config, fixture.controlExpect.ua_config);
  }
});

test("B1: the verified template materializes into the exact stored profile", async () => {
  const { patch, stored } = applyAndStore(await facebookOption());
  assert.equal(patch.ok, true);
  assertSerializedExact(stored, fixture.expect, "verified template materialization");
});

test("B2: verified materialization — UA, config, selection and provenance are exact", async () => {
  const { stored } = applyAndStore(await facebookOption());
  assert.equal(stored.navigator.user_agent, FACEBOOK_UA);
  assert.deepEqual(stored.ua_config, {
    schema_version: 1,
    mode: "application",
    selected: {
      catalog_release_id: "2026.11.28.3",
      platform: "android",
      device_id: null,
      browser_id: null,
      browser_version: null,
      template_id: VERIFIED_ID,
    },
    custom_override: false,
    origin: "donor",
  });
  assert.equal("override_base" in stored.ua_config, false, "the patch's override lifecycle removed the baseline");
  assert.equal(stored.navigator.platform, "Linux armv8l");
  assert.equal(stored.client_hints.platform, "Android");
  // Nothing outside the pick moved: the fingerprint preset, the
  // profile identity and the stored screen/noise blocks are prev's.
  assert.equal(stored._meta.gpu_preset_id, fixture.prev._meta.gpu_preset_id);
  assert.equal(stored._meta.id, fixture.prev._meta.id);
  assert.deepEqual(stored.screen, fixture.controlExpect.screen);
  assert.deepEqual(stored.noise, fixture.controlExpect.noise);
});

test("B3: the materialized profile re-opens and verifies against its own catalog baseline", async () => {
  const snapshot = await realSnapshot();
  const fb = await facebookOption();
  const { stored } = applyAndStore(fb);
  const cfg = parseUaConfig(stored.ua_config);
  assert.ok(cfg, "the stored config parses back");
  assert.equal(verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg, stored.navigator.user_agent).state, "verified");
  assert.equal(appTemplateOptionIsCurrent(cfg.selected, fb), true);
});

test("the materialization flow mutates neither the stored profile nor the library entry it was given", async () => {
  const fresh = loadFixture();
  applyAndStore(await facebookOption());
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  for (const option of res.options.filter((o) => o.status === "not-applicable")) applyAndStore(option);
  assert.deepEqual(fixture.prev, fresh.prev, "prev was mutated");
  assert.deepEqual(fixture.lib, fresh.lib, "the library entry was mutated");
});
