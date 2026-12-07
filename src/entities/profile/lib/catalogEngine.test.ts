import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import { generateBrowserUa, generateVerifiedAppUa } from "./uaGenerator.ts";
import type { UaSelection } from "../model/types.ts";

/** Phase 5.4.2.3: the catalog engine descriptor. Known, unknown, and
 *  mismatched engines are exercised end-to-end through the accepted
 *  Phase 5.4.2.1 generator against the real bundled snapshot. */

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

const chromeSelection: UaSelection = {
  catalog_release_id: "2026.11.28.3",
  platform: "windows",
  device_id: null,
  browser_id: "chrome",
  browser_version: "158.0.0.0",
  template_id: null,
};

const facebookSelection: UaSelection = {
  catalog_release_id: "2026.11.28.3",
  platform: "android",
  device_id: null,
  browser_id: null,
  browser_version: null,
  template_id: "facebook-android-fb4a-observed-2026-v1",
};

test("known engine: the descriptor passes through exactly", () => {
  assert.deepEqual(catalogEngineVersion({ engine_version: "158.0.8127.36" }), {
    ok: true,
    engineVersion: "158.0.8127.36",
  });
  assert.deepEqual(catalogEngineVersion({ engine_version: " 159.0.0.0 " }), {
    ok: true,
    engineVersion: "159.0.0.0",
  });
});

test("unknown engine: missing or empty caps fail closed", () => {
  for (const caps of [null, undefined, {}, { engine_version: null }, { engine_version: "" }, { engine_version: "   " }]) {
    const res = catalogEngineVersion(caps);
    assert.equal(res.ok, false, JSON.stringify(caps));
    if (!res.ok) assert.match(res.error, /engine unknown/);
  }
});

test("unknown engine: a malformed descriptor fails closed", () => {
  for (const v of ["unknown", "158.x", "v158", "158.0.0.0-beta"]) {
    assert.equal(catalogEngineVersion({ engine_version: v }).ok, false, v);
  }
});

test("no compiled-in fallback: an empty descriptor never yields CHROMIUM_VERSION", () => {
  // src-tauri's compiled-in CHROMIUM_VERSION is 158.0.8127.36. A catalog
  // decision must never silently substitute it for an unknown engine.
  const res = catalogEngineVersion({ engine_version: "" });
  assert.equal(res.ok, false);
});

test("known + matching engine: catalog generation proceeds", async () => {
  const snapshot = await loadSnapshot();
  const descriptor = catalogEngineVersion({ engine_version: "158.0.0.0" });
  assert.equal(descriptor.ok, true);
  if (!descriptor.ok) return;
  const browser = generateBrowserUa(catalogRead(snapshot), chromeSelection, { engineVersion: descriptor.engineVersion });
  assert.equal(browser.ok, true);
  if (browser.ok) assert.equal(browser.application, "eligible");
  const app = generateVerifiedAppUa(catalogRead(snapshot), facebookSelection, { engineVersion: descriptor.engineVersion });
  assert.equal(app.ok, true);
  if (app.ok) assert.equal(app.application, "eligible");
});

test("known + mismatched engine: catalog generation is rejected", async () => {
  const snapshot = await loadSnapshot();
  const descriptor = catalogEngineVersion({ engine_version: "159.0.0.0" });
  assert.equal(descriptor.ok, true);
  if (!descriptor.ok) return;
  const browser = generateBrowserUa(catalogRead(snapshot), chromeSelection, { engineVersion: descriptor.engineVersion });
  assert.equal(browser.ok, false);
  if (!browser.ok) assert.match(browser.error, /engine major/);
  const app = generateVerifiedAppUa(catalogRead(snapshot), facebookSelection, { engineVersion: descriptor.engineVersion });
  assert.equal(app.ok, false);
  if (!app.ok) assert.match(app.error, /engine major/);
});

test("unknown engine: the catalog flow stops at the descriptor", () => {
  // The descriptor failure is the flow's result: generation is never
  // attempted with an invented version.
  const descriptor = catalogEngineVersion({ engine_version: "" });
  assert.equal(descriptor.ok, false);
});
