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
// changes (the same approach as presetSerialization.test.ts).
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

const { defaultForm, toStored } = await import("./form.ts");
const { FALLBACK_ENGINE_MAJOR, engineDefaultUa, defaultClientHints } = await import("../lib/engineDefault.ts");
const { parseUserAgent, validateUaConsistency } = await import("../lib/uaConsistency.ts");
const { parseUaConfig, classifyUa } = await import("./uaConfig.ts");
const { platformFieldsForOs } = await import("../lib/platformFields.ts");
const { useGpuCompat } = await import("../../../shared/model/gpuCompat.ts");

/** Phase 4.3c.7, Item 4 — donor-less per-OS default generation.
 *
 *  The gap this closes: engineDefault.test.ts proves the per-OS default
 *  UA strings and hints objects in isolation, and Items 1–3 proved the
 *  save boundary, the donor-based preset operations and the template
 *  boundary — but nothing ever built a brand-new profile with NO donor
 *  (no fingerprint template picked, no stored profile to copy) and
 *  checked the whole profile that path produces, per OS, through
 *  serialization and validation.
 *
 *  The traced donor-less path (the app's real creation flow):
 *  useProfile.createProfile looks the form's gpu_preset_id up in the
 *  fingerprint library; no pick means `fp = null`, and the first save is
 *  `toStored(form, null)` with no prev. The form itself starts as
 *  `defaultForm(engineMajor)` (via fromStored(null, …)): gpu_preset_id
 *  "", ua_config null, and its user_agent from the engine-default family
 *  — `engineDefaultUa(os, major)`, the per-OS default generator in
 *  engineDefault.ts, whose UA templates exist for exactly the desktop
 *  branches windows / macos / linux (DesktopOs). Android has NO
 *  engine-default UA template (hints derivation only, Phase 5.4.4) and
 *  iOS has no default branch at all; neither is tested as a UA branch
 *  because neither exists in the code.
 *
 *  Audited expectations behind the fixture (read from the code, then
 *  confirmed against the output):
 *  - The first-save ua_config is the provenance marker
 *    { schema_version 1, mode "browser", selected null,
 *      custom_override false, origin "engine-default" } — a catalog
 *    selection is never fabricated for a donor-less profile
 *    (uaConfigForStored), and the block classifies "normal".
 *  - With the engine REPORTED (caps engine_version 158.0.8127.36), the
 *    new profile derives its client hints from its own UA: the OS's own
 *    hints platform and brand_version "158". With the engine
 *    UNREPORTED, the UA is the fallback default (the same 158 bytes)
 *    and NO hints object is manufactured — the unverified fallback
 *    never hardens into a brand version (Phase 5.4.4.2 correction).
 *  - Nothing donor-shaped exists to borrow: no webgl or window block,
 *    no navigator.platform (absent, not another OS's), the screen is
 *    only the operator's refresh rate (the backend fits the size to
 *    the host display at creation), and the form's own hardware
 *    defaults (8 cores / 16 GB) stand.
 */

type OsCase = {
  os: "windows" | "macos" | "linux";
  ua: string;
  hints: { platform: string; brand_version: string };
  reported: any;
  unreported: any;
};

const fixturePath = new URL("./donorless-default-fixtures.json", import.meta.url);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as { cases: OsCase[] };
const OSES = ["windows", "macos", "linux"] as const;

/** The distinctive platform token each desktop branch's UA carries. */
const OS_TOKEN: Record<(typeof OSES)[number], string> = {
  windows: "Windows NT 10.0; Win64; x64",
  macos: "Macintosh; Intel Mac OS X 10_15_7",
  linux: "X11; Linux x86_64",
};

const setEngineReported = (reported: boolean) =>
  useGpuCompat.setState({ caps: reported ? ({ engine_version: "158.0.8127.36" } as any) : null });

/** The donor-less creation, exactly as createProfile performs its first
 *  save: a fresh form carrying the OS's engine-default UA, no library
 *  entry, no previous profile. Returns the live object; callers
 *  serialize it the way the backend receives it (JSON). */
function donorlessProfile(os: (typeof OSES)[number], reported: boolean): any {
  setEngineReported(reported);
  const major = reported ? FALLBACK_ENGINE_MAJOR : null;
  const form = { ...defaultForm(major), user_agent: engineDefaultUa(os, major) };
  assert.equal(form.gpu_preset_id, "", "the form starts with no donor picked");
  assert.equal(form.ua_config, null, "the form starts with no catalog selection");
  return toStored(form, null, undefined);
}

const serialized = (out: any): any => JSON.parse(JSON.stringify(out));

test("branch enumeration: the desktop default branches are windows, macos and linux — distinct, each its own OS", () => {
  assert.deepEqual(
    fixture.cases.map((c) => c.os),
    [...OSES],
    "the fixture enumerates exactly the DesktopOs branches",
  );
  const uas = OSES.map((os) => engineDefaultUa(os, 158));
  assert.equal(new Set(uas).size, 3, "the three default UAs are pairwise distinct");
  for (const os of OSES) {
    const ua = engineDefaultUa(os, 158);
    const parsed = parseUserAgent(ua);
    assert.equal(parsed.platform, os, `${os}: the default UA parses as its own platform`);
    assert.equal(parsed.family, "chromium");
    assert.equal(parsed.major, 158);
    assert.ok(ua.includes(OS_TOKEN[os]), `${os}: carries its own platform token`);
    for (const other of OSES) {
      if (other !== os) {
        assert.ok(!ua.includes(OS_TOKEN[other]), `${os}: no ${other} token borrowed`);
      }
    }
  }
});

test("engine line: the donor-less fallback is Chrome 158; a reported major is honored, never hardcoded", () => {
  assert.equal(FALLBACK_ENGINE_MAJOR, 158);
  for (const os of OSES) {
    assert.equal(engineDefaultUa(os, null), engineDefaultUa(os, 158), `${os}: unreported engine falls back to 158`);
    assert.equal(engineDefaultUa(os, undefined), engineDefaultUa(os, 158));
    assert.equal(engineDefaultUa(os, 0), engineDefaultUa(os, 158), `${os}: an unusable major falls back to 158`);
    const reported = engineDefaultUa(os, 160);
    assert.ok(reported.includes("Chrome/160.0.0.0"), `${os}: a reported 160 is used as reported`);
    assert.equal(parseUserAgent(reported).major, 160);
  }
});

test("the creation form itself starts donor-less, on an engine-default UA", () => {
  const fresh = defaultForm(null);
  assert.equal(fresh.gpu_preset_id, "");
  assert.equal(fresh.ua_config, null);
  assert.equal(fresh.user_agent, engineDefaultUa("macos", null));
  assert.equal(parseUserAgent(fresh.user_agent).major, FALLBACK_ENGINE_MAJOR);
});

for (const c of fixture.cases) {
  test(`${c.os} / engine reported: the full serialized donor-less profile matches the fixture exactly`, () => {
    const out = donorlessProfile(c.os, true);
    assert.deepEqual(serialized(out), c.reported, `${c.os}: field presence or values differ`);
    assert.equal(JSON.stringify(serialized(out)), JSON.stringify(c.reported), `${c.os}: serialized representation differs`);
    assert.deepEqual(
      Object.keys(serialized(out)),
      Object.keys(c.reported),
      `${c.os}: top-level key order differs`,
    );
  });

  test(`${c.os} / engine reported: OS identity — its own UA, its own hints platform, no borrowed values`, () => {
    const out = donorlessProfile(c.os, true);
    assert.equal(out.navigator.user_agent, c.ua);
    assert.deepEqual(out.client_hints, c.hints);
    assert.equal(out.client_hints.platform, platformFieldsForOs(c.os)?.clientHintsPlatform);
    for (const other of fixture.cases) {
      if (other.os !== c.os) {
        assert.notEqual(out.client_hints.platform, other.hints.platform, `${c.os}: hints platform is not ${other.os}'s`);
      }
    }
    // Nothing donor-shaped exists to borrow, and no platform is claimed
    // beyond the UA itself.
    assert.equal("platform" in out.navigator, false);
    assert.equal("webgl" in out, false);
    assert.equal("window" in out, false);
    assert.equal(out._meta.gpu_preset_id, "");
    assert.deepEqual(out.screen, { refresh_rate: 60 });
    assert.equal(out.navigator.hardware_concurrency, 8);
    assert.equal(out.navigator.device_memory, 16);
  });

  test(`${c.os} / engine unreported: the fallback default serializes identically, and no hints are manufactured`, () => {
    const out = donorlessProfile(c.os, false);
    assert.equal(out.client_hints, undefined, `${c.os}: the unverified fallback never becomes a brand version`);
    assert.deepEqual(serialized(out), c.unreported, `${c.os}: field presence or values differ`);
    assert.equal(JSON.stringify(serialized(out)), JSON.stringify(c.unreported), `${c.os}: serialized representation differs`);
    // The fallback UA is the very same 158-line bytes as the reported one.
    assert.equal(out.navigator.user_agent, c.ua);
    assert.equal(out.navigator.user_agent, donorlessProfile(c.os, true).navigator.user_agent);
  });

  test(`${c.os}: ua_config is the engine-default provenance marker — no selection is ever fabricated`, () => {
    for (const reported of [true, false]) {
      const out = donorlessProfile(c.os, reported);
      assert.deepEqual(out.ua_config, {
        schema_version: 1,
        mode: "browser",
        selected: null,
        custom_override: false,
        origin: "engine-default",
      });
      assert.equal(classifyUa(out.ua_config), "normal");
    }
  });

  test(`${c.os}: the donor-less default passes the validation boundary in both engine states`, () => {
    for (const reported of [true, false]) {
      const out = donorlessProfile(c.os, reported);
      const cfg = parseUaConfig(out.ua_config);
      // The boundary's own input shape (ua_check's input_of): the OS
      // comes from the selection or the stored navigator platform —
      // a donor-less profile carries neither, so no OS is claimed
      // against it; the engine is the installed 158.
      const boundary = validateUaConsistency({
        userAgent: out.navigator.user_agent,
        clientHints: out.client_hints ?? null,
        uaConfig: cfg,
        profileOs: cfg?.selected?.platform ?? (typeof out.navigator.platform === "string" ? out.navigator.platform : null),
        engineMajor: FALLBACK_ENGINE_MAJOR,
      });
      assert.deepEqual(
        boundary.filter((f) => f.severity === "error"),
        [],
        `${c.os} (reported=${reported}): the boundary reports no errors`,
      );
      // Judged against its own OS explicitly — UA, hints and config in
      // full agreement, not merely unjudged: no findings at all.
      const againstOwnOs = validateUaConsistency({
        userAgent: out.navigator.user_agent,
        clientHints: out.client_hints ?? null,
        uaConfig: cfg,
        profileOs: c.os,
        engineMajor: FALLBACK_ENGINE_MAJOR,
      });
      assert.deepEqual(againstOwnOs, [], `${c.os} (reported=${reported}): fully self-consistent`);
      // And with the engine unknown, acceptance does not depend on the
      // descriptor either.
      const engineUnknown = validateUaConsistency({
        userAgent: out.navigator.user_agent,
        clientHints: out.client_hints ?? null,
        uaConfig: cfg,
        profileOs: c.os,
        engineMajor: null,
      });
      assert.deepEqual(engineUnknown, [], `${c.os} (reported=${reported}): consistent with the engine unknown`);
    }
  });
}

test("android: a hints-only branch exists — and it is the Android branch's own, not a desktop one's", () => {
  // Android has no engine-default UA template (DesktopOs is the desktop
  // set; the Android entry feeds only the hints derivation, Phase
  // 5.4.4). Its hints default is its own platform value.
  assert.deepEqual(defaultClientHints("android", 158), { platform: "Android", brand_version: "158" });
  assert.equal(platformFieldsForOs("android")?.clientHintsPlatform, "Android");
  for (const os of OSES) {
    assert.notEqual(defaultClientHints("android", 158).platform, defaultClientHints(os, 158).platform);
  }
});
