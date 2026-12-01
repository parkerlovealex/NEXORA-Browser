import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogFiles, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import { catalogPickPatch, desktopCatalogOptions, type CatalogOption } from "./catalogPicker.ts";

/** Phase 5.4.3.1 regression suite. Options are enumerated from the REAL
 *  bundled snapshot and judged by the accepted generator; the expected
 *  UA strings are the 5.4.2.1 golden values. */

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

function find(options: CatalogOption[], platform: string, browserId: string, version: string): CatalogOption {
  const hit = options.find((o) => o.platform === platform && o.browserId === browserId && o.browserVersion === version);
  assert.ok(hit, `${platform}/${browserId}/${version} is enumerated`);
  return hit;
}

test("eligible: Windows Chrome 158 at engine 158, with the golden UA", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  assert.equal(chrome.status, "eligible");
  assert.equal(
    chrome.ua,
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
  );
  assert.equal(chrome.selection.catalog_release_id, "2026.11.28.3");
});

test("not-applicable: Firefox and Safari are generated but laboratory-only", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const firefox = find(res.options, "windows", "firefox", "161.0");
  assert.equal(firefox.status, "not-applicable");
  assert.match(firefox.reason ?? "", /cannot back a Chromium live runtime/);
  const safari = find(res.options, "macos", "safari", "27.2");
  assert.equal(safari.status, "not-applicable");
});

test("rejected: Opera 140 under engine 158 carries the generator's mismatch reason", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const opera = find(res.options, "windows", "opera", "140.0.0.0");
  assert.equal(opera.status, "rejected");
  assert.match(opera.reason ?? "", /engine major mismatch/);
  assert.equal(opera.ua, undefined);
});

test("rejected: a different installed engine rejects the 158 selections", async () => {
  const engine159 = catalogEngineVersion({ engine_version: "159.0.0.0" });
  const res = desktopCatalogOptions(await realSnapshot(), engine159);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  assert.equal(chrome.status, "rejected");
});

test("engine unknown: the whole enumeration fails closed", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), catalogEngineVersion(null));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /engine unknown/);
});

test("patch: an eligible pick on a fresh profile writes selection + UA", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  const patch = catalogPickPatch({ ua_config: null }, chrome);
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(patch.user_agent, chrome.ua);
  assert.equal(patch.ua_config.selected?.browser_id, "chrome");
  assert.equal(patch.ua_config.custom_override, false);
  assert.equal("override_base" in patch.ua_config, false);
});

test("patch: provenance is preserved and an old override is cleared", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "macos", "chrome", "158.0.0.0");
  const patch = catalogPickPatch(
    {
      ua_config: {
        schema_version: 1,
        mode: "browser",
        selected: null,
        custom_override: true,
        origin: "donor",
        override_base: { user_agent: "Mozilla/5.0 (old)", source: "donor" },
      },
    },
    chrome,
  );
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(patch.ua_config.origin, "donor");
  assert.equal(patch.ua_config.custom_override, false);
  assert.equal("override_base" in patch.ua_config, false);
  assert.equal(patch.ua_config.selected?.platform, "macos");
});

test("patch: a malformed stored configuration is never replaced", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  const patch = catalogPickPatch({ ua_config: null, ua_config_unparsed: true }, chrome);
  assert.equal(patch.ok, false);
});

test("patch: a not-applicable option cannot be applied", async () => {
  const res = desktopCatalogOptions(await realSnapshot(), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const firefox = find(res.options, "windows", "firefox", "161.0");
  const patch = catalogPickPatch({ ua_config: null }, firefox);
  assert.equal(patch.ok, false);
});
