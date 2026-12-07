import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogFiles, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
import { catalogEngineVersion } from "./catalogEngine.ts";
import { verifyCatalogBaseline } from "./catalogPicker.ts";
import {
  appTemplateOptionIsCurrent, appTemplateOptions, appTemplatePickPatch, type AppTemplateOption,
} from "./catalogTemplates.ts";

/** Phase 5.4.5.1 regression suite. Options are enumerated from the REAL
 *  bundled snapshot and judged by the accepted generateVerifiedAppUa;
 *  the expected UA is the verified template's golden value. The catalog
 *  baseline: 12 records — 1 verified (Facebook Android), 11 candidates. */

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
const engine159 = catalogEngineVersion({ engine_version: "159.0.8154.33" });
const engineUnknown = catalogEngineVersion(null);

const FACEBOOK_UA =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/588.0.0.42.55;IABMV/1;]";

function facebook(options: AppTemplateOption[]): AppTemplateOption {
  const hit = options.find((o) => o.templateId === "facebook-android-fb4a-observed-2026-v1");
  assert.ok(hit, "the Facebook template is enumerated");
  return hit;
}

test("enumeration: 12 records — 1 eligible, 11 not-applicable candidates, none rejected at engine 158", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.options.length, 12);
  assert.equal(res.options.filter((o) => o.status === "eligible").length, 1);
  assert.equal(res.options.filter((o) => o.status === "not-applicable").length, 11);
  assert.equal(res.options.filter((o) => o.status === "rejected").length, 0);
});

test("eligible: the verified Facebook Android template generates its golden UA at engine 158", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const fb = facebook(res.options);
  assert.equal(fb.status, "eligible");
  assert.equal(fb.ua, FACEBOOK_UA);
  assert.equal(fb.app, "facebook");
  assert.equal(fb.platform, "android");
  assert.deepEqual(fb.selection, {
    catalog_release_id: "2026.11.28.3",
    platform: "android",
    device_id: null,
    browser_id: null,
    browser_version: null,
    template_id: "facebook-android-fb4a-observed-2026-v1",
  });
});

test("candidates: never applicable, with the generator's own not-verified reason", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  for (const opt of res.options.filter((o) => o.status === "not-applicable")) {
    assert.equal(opt.ua, undefined);
    assert.match(opt.reason ?? "", /not verified \(status: candidate\); candidate templates are never generated/);
    const patch = appTemplatePickPatch({ ua_config: null }, opt);
    assert.equal(patch.ok, false, "a candidate can never be applied");
  }
});

test("rejected at engine 159: the template's literal Chrome 158 is never rewritten to fit", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine159);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const fb = facebook(res.options);
  assert.equal(fb.status, "rejected");
  assert.match(fb.reason ?? "", /engine major mismatch: the template's Chromium major is 158, the installed engine is 159/);
  assert.equal(fb.ua, undefined);
});

test("unknown engine: the enumeration fails closed", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engineUnknown);
  assert.equal(res.ok, false);
});

test("pick patch: exactly the application config and the Android platform mappings", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const patch = appTemplatePickPatch({ ua_config: null }, facebook(res.options));
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(patch.user_agent, FACEBOOK_UA);
  assert.equal(patch.ua_config.mode, "application");
  assert.equal(patch.ua_config.selected?.template_id, "facebook-android-fb4a-observed-2026-v1");
  assert.equal(patch.ua_config.custom_override, false);
  assert.equal(patch.navigator_platform, "Linux armv8l");
  assert.equal(patch.client_hints_platform, "Android");
});

test("pick patch: provenance preserved, override base dropped, unparsed refused", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const fb = facebook(res.options);
  const existing: any = {
    schema_version: 1, mode: "browser", selected: null, custom_override: true,
    origin: "donor", override_base: { user_agent: "donor ua", source: "donor" },
  };
  const patch = appTemplatePickPatch({ ua_config: existing }, fb);
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(patch.ua_config.origin, "donor");
  assert.equal(patch.ua_config.custom_override, false);
  assert.equal("override_base" in patch.ua_config, false);
  const refused = appTemplatePickPatch({ ua_config: null, ua_config_unparsed: true }, fb);
  assert.equal(refused.ok, false);
});

test("baseline: a stored template pick verifies; a tampered UA is superseded", async () => {
  const snapshot = await realSnapshot();
  const res = appTemplateOptions(catalogRead(snapshot), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const fb = facebook(res.options);
  const patch = appTemplatePickPatch({ ua_config: null }, fb);
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(
    verifyCatalogBaseline(catalogRead(snapshot), engine158, patch.ua_config, patch.user_agent).state,
    "verified",
  );
  assert.equal(
    verifyCatalogBaseline(catalogRead(snapshot), engine158, patch.ua_config, "Mozilla/5.0 (tampered)").state,
    "superseded",
  );
});

test("current identity: template, platform and release must all match", async () => {
  const res = appTemplateOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const fb = facebook(res.options);
  assert.equal(appTemplateOptionIsCurrent(fb.selection, fb), true);
  assert.equal(appTemplateOptionIsCurrent({ ...fb.selection, catalog_release_id: "2026.11.25.7" }, fb), false);
  assert.equal(appTemplateOptionIsCurrent({ ...fb.selection, template_id: null }, fb), false);
  assert.equal(appTemplateOptionIsCurrent(null, fb), false);
});
