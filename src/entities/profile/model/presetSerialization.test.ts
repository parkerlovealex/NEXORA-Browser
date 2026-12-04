import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The modules under test (`./form.ts` and its graph) use the app's
// extensionless and directory import specifiers, which Vite resolves but
// `node --test` cannot, and one graph member (shared/i18n) imports its
// locale JSON without the import attribute node ESM requires. Retry
// specifiers with the file shapes Vite would find, and serve JSON files
// as default-export modules — test-file plumbing only; no app file
// changes (the same approach as api.test.ts, extended for directory and
// JSON imports).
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

const { toStored, fromStored } = await import("./form.ts");
const { gpuOnlyPatch, completePresetPatch } = await import("../lib/presetPatch.ts");

/** Phase 4.3c.7, Item 2 — serialized-output verification for the two
 *  preset operations (Phase 4.3c.5).
 *
 *  The gap this closes: presetPatch.test.ts proves what the two patches
 *  do to the FORM, and uaConfig.test.ts proves the ua_config block's own
 *  serialization — but nothing ran a preset operation through the real
 *  `toStored` and checked the whole stored profile that lands on disk.
 *  These tests model the app's exact flow (useFingerprintPick patches
 *  the editor draft; saveProfile then calls
 *  `toStored(draft, entryFor(draft.gpu_preset_id), prevStored)`) and
 *  compare the FULL serialized output against
 *  preset-serialization-fixtures.json — deep equality for field
 *  presence and values, and a JSON string comparison for the exact
 *  serialized representation including key order.
 *
 *  Audited expectations behind the fixtures (read from the code, then
 *  confirmed against the output):
 *  - A preset switch changes the template, so `toStored` rebuilds on
 *    the donor payload (its `keep` rule): the donor's screen and webgl
 *    blocks carry over, a window block the donor does not carry is not
 *    kept, and noise seeds restart at 0 (the backend derives fresh
 *    ones). `_meta` is merged from the stored profile either way, so
 *    created_at / pinned / folder and the other profile-owned keys
 *    survive.
 *  - GPU-only: the patch carries no user_agent, no ua_config and no
 *    platform_version, so the serialized UA and ua_config are the
 *    profile's own, byte-for-byte. The serialized platform_version is
 *    the donor template's own value — the form field stays empty
 *    ("inherit donor"), so nothing overwrites the donor base value;
 *    that is the template switch above, not the patch smuggling a
 *    platform version in.
 *  - Complete preset: the donor UA replaces the effective UA, the
 *    patch's platform_version is written into BOTH navigator and
 *    client_hints, the platform fields follow the donor's OS, and the
 *    ua_config provenance is exact: catalog selection and origin
 *    preserved, manual override cleared, override baseline removed.
 */

type FixtureCase = {
  name: string;
  op: "gpu-only" | "complete";
  prev: any;
  current?: any;
  donor: any;
  picks: any;
  controlExpect?: any;
  expect: any;
};

const fixturePath = new URL("./preset-serialization-fixtures.json", import.meta.url);
const loadFixture = (): { cases: FixtureCase[] } => JSON.parse(readFileSync(fixturePath, "utf8"));
const fixture = loadFixture();
const clone = (x: any) => JSON.parse(JSON.stringify(x));

/** The editor flow, end to end: stored profile -> form -> the op's
 *  patch -> the real toStored with the donor as the form's library
 *  entry and the stored profile as prev. */
function runCase(c: FixtureCase): { out: any; control?: any } {
  const form0 = fromStored(clone(c.prev));
  const patch =
    c.op === "gpu-only" ? gpuOnlyPatch(form0, clone(c.donor), c.picks) : completePresetPatch(form0, clone(c.donor), c.picks);
  const form = { ...form0, ...patch };
  const out = toStored(form, clone(c.donor), clone(c.prev));
  const control = c.current ? toStored(form0, clone(c.current), clone(c.prev)) : undefined;
  return { out, control };
}

const byOp = (op: FixtureCase["op"]): FixtureCase => {
  const c = fixture.cases.find((x) => x.op === op);
  assert.ok(c, `fixture carries a ${op} case`);
  return c;
};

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
      assert.deepEqual(
        Object.keys(actual[block]),
        Object.keys(expected[block]),
        `${what}: key order inside ${block} differs`,
      );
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

test("gpu-only preset: the full serialized output matches the fixture exactly", () => {
  const c = byOp("gpu-only");
  const { out } = runCase(c);
  assertSerializedExact(out, c.expect, c.name);
});

test("gpu-only preset: the un-patched control serialization matches its fixture exactly", () => {
  const c = byOp("gpu-only");
  const { control } = runCase(c);
  assert.ok(control && c.controlExpect, "the gpu-only case carries a control");
  assertSerializedExact(control, c.controlExpect, `${c.name} (control)`);
});

test("gpu-only preset: UA and ua_config serialize byte-for-byte as the profile's own", () => {
  const c = byOp("gpu-only");
  const { out, control } = runCase(c);
  // The identity guarantee of the GPU-only op, at the serialized level:
  // the donor's UA (a different, newer one) must not appear anywhere.
  assert.equal(out.navigator.user_agent, c.prev.navigator.user_agent);
  assert.notEqual(out.navigator.user_agent, c.donor.payload.navigator.user_agent);
  // Provenance untouched: same block the control save writes, and the
  // same values the stored profile already carried.
  assert.equal(JSON.stringify(out.ua_config), JSON.stringify(control.ua_config));
  assert.deepEqual(out.ua_config, c.prev.ua_config);
  // What the op DID change: the preset id and the drawn hardware.
  assert.equal(out._meta.gpu_preset_id, c.donor.id);
  assert.equal(out.navigator.hardware_concurrency, c.picks.hardware_concurrency);
  assert.equal(out.navigator.device_memory, c.picks.device_memory);
  // The new template's own blocks are the base now.
  assert.deepEqual(out.webgl, c.donor.payload.webgl);
  assert.deepEqual(out.screen, { ...c.donor.payload.screen, refresh_rate: c.prev.screen.refresh_rate });
});

test("complete preset: the full serialized output matches the fixture exactly", () => {
  const c = byOp("complete");
  const { out } = runCase(c);
  assertSerializedExact(out, c.expect, c.name);
});

test("complete preset: UA, platform version and platform fields all follow the donor", () => {
  const c = byOp("complete");
  const { out } = runCase(c);
  assert.equal(out.navigator.user_agent, c.donor.payload.navigator.user_agent);
  assert.notEqual(out.navigator.user_agent, c.prev.navigator.user_agent);
  // The patch's platform_version lands in both serialized places.
  assert.equal(out.navigator.platform_version, c.picks.platform_version);
  assert.equal(out.client_hints.platform_version, c.picks.platform_version);
  // The donor declares only its OS, so the canonical per-OS platform
  // values are what serialize (Phase 5.4.3.2).
  assert.equal(out.navigator.platform, "MacIntel");
  assert.equal(out.client_hints.platform, "macOS");
  assert.equal(out._meta.gpu_preset_id, c.donor.id);
  assert.deepEqual(out.webgl, c.donor.payload.webgl);
});

test("complete preset: ua_config provenance — selection and origin kept, override and baseline gone", () => {
  const c = byOp("complete");
  const { out } = runCase(c);
  assert.equal(out.ua_config.custom_override, false);
  assert.equal("override_base" in out.ua_config, false);
  assert.deepEqual(out.ua_config.selected, c.prev.ua_config.selected);
  assert.equal(out.ua_config.origin, c.prev.ua_config.origin);
  assert.equal(out.ua_config.schema_version, 1);
  assert.equal(out.ua_config.mode, c.prev.ua_config.mode);
});

test("neither operation mutates the stored profile or the donor entry it was given", () => {
  const fresh = loadFixture();
  for (const c of fixture.cases) {
    runCase(c);
    const pristine = fresh.cases.find((x) => x.name === c.name)!;
    assert.deepEqual(c.prev, pristine.prev, `${c.name}: prev was mutated`);
    assert.deepEqual(c.donor, pristine.donor, `${c.name}: donor was mutated`);
  }
});
