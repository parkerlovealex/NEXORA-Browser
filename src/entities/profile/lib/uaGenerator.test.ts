import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { generateBrowserUa, generateVerifiedAppUa } from "./uaGenerator.ts";
import type { UaSelection } from "../model/types.ts";

/** Phase 5.4.2.1 golden-fixture suite. The fixtures' expected strings were
 *  captured from the website generator itself (see the fixture file's
 *  "source" note) and are shared with the Rust re-derivation tests in
 *  Phase 5.4.2.4 — never edit an expected string by hand. */

const readBundled = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

async function loadSnapshot(): Promise<CatalogSnapshot> {
  const res = await loadCatalogSnapshot({
    manifest: readBundled("catalog-manifest.json"),
    desktop: readBundled("desktop-catalog.json"),
    devices: readBundled("devices.json"),
    uaTemplates: readBundled("ua_templates.json"),
  });
  if (!res.ok) throw new Error(res.error);
  return res.snapshot;
}

interface Fixture {
  id: string;
  kind: "browser" | "app";
  selection: UaSelection;
  engineVersion: string | null;
  expected:
    | { outcome: "generated"; application: "eligible" | "not-applicable"; ua: string }
    | { outcome: "rejected"; errorIncludes: string };
}

const fixtureFile = JSON.parse(
  readFileSync(new URL("./ua-generator-fixtures.json", import.meta.url), "utf8"),
) as { catalogReleaseId: string; fixtures: Fixture[] };

test("the fixture file belongs to the bundled catalog release", async () => {
  const snapshot = await loadSnapshot();
  assert.equal(fixtureFile.catalogReleaseId, snapshot.releaseId);
  assert.ok(fixtureFile.fixtures.length >= 10);
});

for (const fixture of fixtureFile.fixtures) {
  test(`golden fixture: ${fixture.id}`, async () => {
    const snapshot = await loadSnapshot();
    const res =
      fixture.kind === "browser"
        ? generateBrowserUa(catalogRead(snapshot), fixture.selection, { engineVersion: fixture.engineVersion })
        : generateVerifiedAppUa(catalogRead(snapshot), fixture.selection, { engineVersion: fixture.engineVersion });
    if (fixture.expected.outcome === "rejected") {
      assert.equal(res.ok, false, `expected rejection, got ${JSON.stringify(res)}`);
      if (!res.ok) assert.ok(res.error.includes(fixture.expected.errorIncludes), `error "${res.error}" should mention "${fixture.expected.errorIncludes}"`);
      return;
    }
    assert.equal(res.ok, true, `expected generation, got ${JSON.stringify(res)}`);
    if (!res.ok) return;
    assert.equal(res.ua, fixture.expected.ua);
    assert.equal(res.application, fixture.expected.application);
  });
}

const baseSelection: UaSelection = {
  catalog_release_id: "2026.11.28.3",
  platform: "windows",
  device_id: null,
  browser_id: "chrome",
  browser_version: "158.0.0.0",
  template_id: null,
};

test("a stale catalog release id is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateBrowserUa(catalogRead(snapshot), { ...baseSelection, catalog_release_id: "2026.11.28.2" }, { engineVersion: "158.0.0.0" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /stale selection/);
});

test("an unknown desktop browser version is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateBrowserUa(catalogRead(snapshot), { ...baseSelection, browser_version: "999.0.0.0" }, { engineVersion: "158.0.0.0" });
  assert.equal(res.ok, false);
});

test("an unknown Android device is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    { ...baseSelection, platform: "android", device_id: "no-such-device", browser_version: "159.0.8154.33" },
    { engineVersion: "159.0.8154.33" },
  );
  assert.equal(res.ok, false);
});

test("a Chromium selection with an unknown engine is rejected, never substituted", async () => {
  const snapshot = await loadSnapshot();
  const res = generateBrowserUa(catalogRead(snapshot), baseSelection, { engineVersion: null });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /engine unknown/);
});

test("an Android device whose latest OS version has no catalog build is rejected", async () => {
  const snapshot = await loadSnapshot();
  const devices = JSON.parse(JSON.stringify(snapshot.devices));
  const s24 = devices.android.find((d: any) => d.id === "galaxy-s24");
  delete s24.builds["17"];
  s24.buildsRecent = (s24.buildsRecent ?? []).filter((x: any) => String(x.version) !== "17");
  const mutated = { ...snapshot, devices };
  const res = generateBrowserUa(
    catalogRead(mutated),
    { ...baseSelection, platform: "android", device_id: "galaxy-s24", browser_version: "159.0.8154.33" },
    { engineVersion: "159.0.8154.33" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /no build/);
});

test("unknown compatibility surfaces the catalog's own reason", async () => {
  const snapshot = await loadSnapshot();
  const res = generateBrowserUa(
    catalogRead(snapshot),
    { ...baseSelection, platform: "android", device_id: "galaxy-s24", browser_id: "edge", browser_version: "158.0.4370.33" },
    { engineVersion: "159.0.0.0" },
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.application, "not-applicable");
  assert.equal(res.reason, snapshot.devices.meta.browserVersionCompatibility.edgeAndroid["158.0.4370.33"].reason);
});

test("the browser and app entry points reject each other's selections", async () => {
  const snapshot = await loadSnapshot();
  const appSelection: UaSelection = {
    ...baseSelection,
    platform: "android",
    browser_id: null,
    browser_version: null,
    template_id: "facebook-android-fb4a-observed-2026-v1",
  };
  assert.equal(generateBrowserUa(catalogRead(snapshot), appSelection).ok, false);
  assert.equal(generateVerifiedAppUa(catalogRead(snapshot), baseSelection).ok, false);
});

test("an unknown template id is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateVerifiedAppUa(catalogRead(snapshot), {
    ...baseSelection,
    platform: "android",
    browser_id: null,
    browser_version: null,
    template_id: "no-such-template",
  });
  assert.equal(res.ok, false);
});

test("the verified Facebook template keeps its literal tokens when the engine matches", async () => {
  const snapshot = await loadSnapshot();
  const res = generateVerifiedAppUa(
    catalogRead(snapshot),
    {
      ...baseSelection,
      platform: "android",
      browser_id: null,
      browser_version: null,
      template_id: "facebook-android-fb4a-observed-2026-v1",
    },
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, true);
  if (!res.ok) return;
  // The observed UA is literal: Chrome/158 and "Android 10; K" never change.
  assert.ok(res.ua.includes("Chrome/158.0.0.0"));
  assert.ok(res.ua.includes("Android 10; K"));
  assert.ok(res.ua.includes("FBAV/588.0.0.42.55"));
});

test("an application selection claiming the wrong platform is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateVerifiedAppUa(
    catalogRead(snapshot),
    {
      ...baseSelection,
      platform: "ios",
      browser_id: null,
      browser_version: null,
      template_id: "facebook-android-fb4a-observed-2026-v1",
    },
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /android template/);
});

test("a mixed browser/application selection is rejected", async () => {
  const snapshot = await loadSnapshot();
  const res = generateVerifiedAppUa(
    catalogRead(snapshot),
    {
      ...baseSelection,
      platform: "android",
      browser_id: "chrome",
      browser_version: null,
      template_id: "facebook-android-fb4a-observed-2026-v1",
    },
    { engineVersion: "158.0.0.0" },
  );
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /mixed selection/);
});
