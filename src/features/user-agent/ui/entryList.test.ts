import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The view model reads through the Stage 3B model, whose graph
// uses the app's extensionless import specifiers and imports
// locale JSON without the attribute node ESM requires. Same
// test-file plumbing as uaStudio.test.ts; no app file changes.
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

const {
  studioDeviceLabel,
  studioEntryRows,
  studioPlatformOptions,
  studioResultEntryName,
  studioVersionsAreCustom,
} = await import("./entryList.ts");

/** User-Agent Studio view model (v2.3.0 Stage 3C). A hand-built
 *  facade stub in the dataset's real shapes: only the accessors
 *  the view model calls are provided. */

const TEMPLATES: Record<string, any> = {
  "tpl.windows.chrome": {
    id: "tpl.windows.chrome",
    os_id: "windows",
    browser_id: "chrome",
    actual_os_version: "10",
    fixture: { browser_version: "150.0.0.0", engine_version: "150.0.0.0", os_version_token: "10.0" },
  },
  "tpl.android.chrome": {
    id: "tpl.android.chrome",
    os_id: "android",
    browser_id: "chrome",
    actual_os_version: null,
    fixture: { browser_version: "151.0.0.0", engine_version: null },
  },
};

function stubRead(): any {
  return {
    operatingSystems: () => [
      { id: "windows", display_name: "Windows" },
      { id: "android", display_name: "Android" },
      { id: "mystery" },
    ],
    browserDefinitions: () => [
      { id: "chrome", display_name: "Chrome" },
      { id: "firefox", display_name: "Firefox" },
    ],
    templateClassifications: () => [
      { templateId: "tpl.windows.chrome", classification: "verified", osId: "windows", browserId: "chrome" },
      { templateId: "cand.windows.edge", classification: "candidate", osId: "windows", browserId: "edge" },
      { templateId: "tpl.windows.firefox", classification: "deferred", osId: "windows", browserId: "firefox" },
      { templateId: "tpl.android.chrome", classification: "verified", osId: "android", browserId: "chrome" },
    ],
    unifiedTemplate: (id: string) => TEMPLATES[id] ?? null,
    versionMapping: () => null,
    tokenSequence: (id: string) =>
      id === "tpl.android.chrome"
        ? [{ kind: "token", version_source: "engine_version" }]
        : [{ kind: "token", version_source: "browser_version" }],
  };
}

test("platform options follow dataset order and display names", () => {
  assert.deepEqual(studioPlatformOptions(stubRead()), [
    { id: "windows", displayName: "Windows" },
    { id: "android", displayName: "Android" },
    { id: "mystery", displayName: "mystery" },
  ]);
});

test("entry rows account for every classification in dataset order", () => {
  const rows = studioEntryRows(stubRead(), "windows");
  assert.deepEqual(
    rows.map((r) => [r.templateId, r.classification]),
    [
      ["tpl.windows.chrome", "verified"],
      ["cand.windows.edge", "candidate"],
      ["tpl.windows.firefox", "deferred"],
    ],
  );
  // Verified rows carry the recorded fixture version; candidate
  // and deferred rows carry none. Names resolve through the
  // browser definitions, falling back to the raw id.
  assert.equal(rows[0].browserName, "Chrome");
  assert.equal(rows[0].fixtureBrowserVersion, "150.0.0.0");
  assert.equal(rows[1].browserName, "edge");
  assert.equal(rows[1].fixtureBrowserVersion, null);
  assert.equal(rows[2].browserName, "Firefox");
  assert.equal(rows[2].fixtureBrowserVersion, null);
});

test("entry rows are scoped to the platform", () => {
  const rows = studioEntryRows(stubRead(), "android");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].templateId, "tpl.android.chrome");
  assert.equal(rows[0].fixtureBrowserVersion, "151.0.0.0");
  assert.deepEqual(studioEntryRows(stubRead(), "nowhere"), []);
});

test("result names resolve through the entry's browser definition", () => {
  assert.equal(studioResultEntryName(stubRead(), "tpl.windows.chrome"), "Chrome");
  assert.equal(studioResultEntryName(stubRead(), "cand.windows.edge"), "edge");
  assert.equal(studioResultEntryName(stubRead(), "tpl.unknown"), "tpl.unknown");
});

test("device labels follow the brand and model rule", () => {
  assert.equal(studioDeviceLabel({ brand: "Samsung", model: "Galaxy S24", id: "s24" }), "Samsung Galaxy S24");
  assert.equal(studioDeviceLabel({ id: "x1" }), "x1");
  assert.equal(studioDeviceLabel({ brand: "Google", id: "pixel-8" }), "Google pixel-8");
});

const INPUTS = {
  needsEngineVersion: false,
  fixtureBrowserVersion: "150.0.0.0",
  fixtureEngineVersion: "150.0.0.0",
  recordedOsVersionToken: "10.0",
};

test("the recorded set is not custom", () => {
  assert.equal(
    studioVersionsAreCustom(INPUTS, { browserVersion: "150.0.0.0", engineVersion: "150.0.0.0", osVersionToken: "10.0" }),
    false,
  );
  // An empty token field means the recorded token (the model's
  // own default), so it is not custom either.
  assert.equal(
    studioVersionsAreCustom(INPUTS, { browserVersion: "150.0.0.0", engineVersion: "150.0.0.0", osVersionToken: "" }),
    false,
  );
});

test("any edited version makes the set custom", () => {
  assert.equal(
    studioVersionsAreCustom(INPUTS, { browserVersion: "151.0.0.0", engineVersion: "150.0.0.0", osVersionToken: "10.0" }),
    true,
  );
  assert.equal(
    studioVersionsAreCustom(INPUTS, { browserVersion: "150.0.0.0", engineVersion: "151.0.0.0", osVersionToken: "10.0" }),
    true,
  );
  assert.equal(
    studioVersionsAreCustom(INPUTS, { browserVersion: "150.0.0.0", engineVersion: "150.0.0.0", osVersionToken: "11.0" }),
    true,
  );
});

test("an entry without a recorded set treats empty fields as recorded", () => {
  const bare = { needsEngineVersion: false, fixtureBrowserVersion: null, fixtureEngineVersion: null, recordedOsVersionToken: null };
  assert.equal(studioVersionsAreCustom(bare, { browserVersion: "", engineVersion: "", osVersionToken: "" }), false);
  assert.equal(studioVersionsAreCustom(bare, { browserVersion: "1.0", engineVersion: "", osVersionToken: "" }), true);
});
