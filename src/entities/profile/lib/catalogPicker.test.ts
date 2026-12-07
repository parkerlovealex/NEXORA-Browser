import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadCatalogSnapshot, type CatalogFiles, type CatalogSnapshot } from "../../catalog/model/catalogLoader.ts";
import { catalogRead } from "../../catalog/model/catalogRead.ts";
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
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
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
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const firefox = find(res.options, "windows", "firefox", "161.0");
  assert.equal(firefox.status, "not-applicable");
  assert.match(firefox.reason ?? "", /cannot back a Chromium live runtime/);
  const safari = find(res.options, "macos", "safari", "27.2");
  assert.equal(safari.status, "not-applicable");
});

test("rejected: Opera 140 under engine 158 carries the generator's mismatch reason", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const opera = find(res.options, "windows", "opera", "140.0.0.0");
  assert.equal(opera.status, "rejected");
  assert.match(opera.reason ?? "", /engine major mismatch/);
  assert.equal(opera.ua, undefined);
});

test("rejected: a different installed engine rejects the 158 selections", async () => {
  const engine159 = catalogEngineVersion({ engine_version: "159.0.0.0" });
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine159);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  assert.equal(chrome.status, "rejected");
});

test("engine unknown: the whole enumeration fails closed", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), catalogEngineVersion(null));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /engine unknown/);
});

test("patch: an eligible pick on a fresh profile writes selection + UA", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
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
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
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
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  const patch = catalogPickPatch({ ua_config: null, ua_config_unparsed: true }, chrome);
  assert.equal(patch.ok, false);
});

test("patch: a not-applicable option cannot be applied", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const firefox = find(res.options, "windows", "firefox", "161.0");
  const patch = catalogPickPatch({ ua_config: null }, firefox);
  assert.equal(patch.ok, false);
});

import { catalogClearOverride, uaEditBaseSource, verifyCatalogBaseline } from "./catalogPicker.ts";
import { validateUaConsistency } from "./uaConsistency.ts";
import type { UaConfig } from "../model/types.ts";

const WIN_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const winChromeSelection = {
  catalog_release_id: "2026.11.28.3",
  platform: "windows" as const,
  device_id: null,
  browser_id: "chrome",
  browser_version: "158.0.0.0",
  template_id: null,
};

function catalogOverrideCfg(overrides: Partial<UaConfig> = {}): UaConfig {
  return {
    schema_version: 1,
    mode: "browser",
    selected: { ...winChromeSelection },
    custom_override: true,
    origin: "donor",
    override_base: { user_agent: WIN_CHROME_UA, source: "catalog" },
    ...overrides,
  };
}

test("patch: a pick carries the approved platform mapping for its OS", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const win = catalogPickPatch({ ua_config: null }, find(res.options, "windows", "chrome", "158.0.0.0"));
  assert.equal(win.ok, true);
  if (win.ok) {
    assert.equal(win.navigator_platform, "Win32");
    assert.equal(win.client_hints_platform, "Windows");
  }
  const mac = catalogPickPatch({ ua_config: null }, find(res.options, "macos", "chrome", "158.0.0.0"));
  assert.equal(mac.ok, true);
  if (mac.ok) {
    assert.equal(mac.navigator_platform, "MacIntel");
    assert.equal(mac.client_hints_platform, "macOS");
  }
});

test("mappings: a picked profile validates with no H3, H4, or W1 findings", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  for (const [platform, browserId] of [["windows", "chrome"], ["macos", "chrome"]] as const) {
    const patch = catalogPickPatch({ ua_config: null }, find(res.options, platform, browserId, "158.0.0.0"));
    assert.equal(patch.ok, true);
    if (!patch.ok) return;
    const findings = validateUaConsistency({
      userAgent: patch.user_agent,
      profileOs: patch.navigator_platform,
      clientHints: { platform: patch.client_hints_platform, brand_version: "158" },
      uaConfig: patch.ua_config,
      engineMajor: 158,
    });
    const bad = findings.filter((f) => f.code === "H3" || f.code === "H4" || f.code === "W1");
    assert.deepEqual(bad, [], `${platform} pick is platform-consistent`);
  }
});

test("provenance decision: a byte-matching selection captures a catalog baseline", async () => {
  const snapshot = await realSnapshot();
  const cfg = catalogOverrideCfg({ custom_override: false, override_base: undefined });
  assert.equal(verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg, WIN_CHROME_UA).state, "verified");
  // …and the catalog source outranks a bound GPU preset.
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: engine158, cfg, currentUa: WIN_CHROME_UA, donorBound: true, existingProfile: true }),
    "catalog",
  );
});

test("provenance decision: a superseded UA falls back to donor/stored priority", async () => {
  const snapshot = await realSnapshot();
  const cfg = catalogOverrideCfg({ custom_override: false, override_base: undefined });
  const donorUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
  assert.equal(verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg, donorUa).state, "superseded");
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: engine158, cfg, currentUa: donorUa, donorBound: true, existingProfile: true }),
    "donor",
  );
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: engine158, cfg, currentUa: donorUa, donorBound: false, existingProfile: true }),
    "stored",
  );
});

test("provenance decision: unverifiable derivation retains a GUARDED catalog baseline", async () => {
  const snapshot = await realSnapshot();
  const cfg = catalogOverrideCfg({ custom_override: false, override_base: undefined });
  // Snapshot still loading (null), engine unknown, stale release: in
  // every case the decision must be the guarded catalog baseline —
  // never a fall-through to donor/stored and their generic Clear.
  assert.equal(verifyCatalogBaseline(null, engine158, cfg, WIN_CHROME_UA).state, "unverifiable");
  assert.equal(
    uaEditBaseSource({ read: null, engine: engine158, cfg, currentUa: WIN_CHROME_UA, donorBound: true, existingProfile: true }),
    "catalog",
  );
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: catalogEngineVersion(null), cfg, currentUa: WIN_CHROME_UA, donorBound: true, existingProfile: true }),
    "catalog",
  );
  const stale: UaConfig = { ...cfg, selected: { ...winChromeSelection, catalog_release_id: "2026.11.24.1" } };
  assert.equal(verifyCatalogBaseline(catalogRead(snapshot), engine158, stale, WIN_CHROME_UA).state, "unverifiable");
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: engine158, cfg: stale, currentUa: WIN_CHROME_UA, donorBound: false, existingProfile: true }),
    "catalog",
  );
});

test("provenance decision: no selection uses the ordinary priority", async () => {
  const snapshot = await realSnapshot();
  assert.equal(verifyCatalogBaseline(catalogRead(snapshot), engine158, null, WIN_CHROME_UA).state, "no-selection");
  assert.equal(
    uaEditBaseSource({ read: catalogRead(snapshot), engine: engine158, cfg: null, currentUa: WIN_CHROME_UA, donorBound: false, existingProfile: false }),
    "engine-default",
  );
});

test("clear: a valid catalog baseline re-derives and clears, selection intact", async () => {
  const snapshot = await realSnapshot();
  const res = catalogClearOverride(catalogOverrideCfg(), catalogRead(snapshot), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.user_agent, WIN_CHROME_UA);
  assert.equal(res.ua_config.custom_override, false);
  assert.equal("override_base" in res.ua_config, false);
  assert.equal(res.ua_config.selected?.browser_id, "chrome");
  assert.equal(res.ua_config.origin, "donor");
});

test("clear: a baseline the generator no longer reproduces blocks Clear", async () => {
  const snapshot = await realSnapshot();
  const tampered = catalogOverrideCfg({
    override_base: { user_agent: WIN_CHROME_UA.replace("158.0.0.0", "157.0.0.0"), source: "catalog" },
  });
  const res = catalogClearOverride(tampered, catalogRead(snapshot), engine158);
  assert.equal(res.ok, false);
});

test("clear: engine mismatch, unknown engine, and stale release all block", async () => {
  const snapshot = await realSnapshot();
  const cfg = catalogOverrideCfg();
  assert.equal(catalogClearOverride(cfg, catalogRead(snapshot), catalogEngineVersion({ engine_version: "159.0.0.0" })).ok, false);
  assert.equal(catalogClearOverride(cfg, catalogRead(snapshot), catalogEngineVersion(null)).ok, false);
  const stale = catalogOverrideCfg({
    selected: { ...winChromeSelection, catalog_release_id: "2026.11.24.1" },
  });
  assert.equal(catalogClearOverride(stale, catalogRead(snapshot), engine158).ok, false);
  assert.equal(catalogClearOverride(cfg, null, engine158).ok, false);
});

test("clear: a not-applicable selection blocks Clear", async () => {
  const snapshot = await realSnapshot();
  const firefoxUa = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0";
  const cfg = catalogOverrideCfg({
    selected: { ...winChromeSelection, browser_id: "firefox", browser_version: "161.0" },
    override_base: { user_agent: firefoxUa, source: "catalog" },
  });
  assert.equal(catalogClearOverride(cfg, catalogRead(snapshot), engine158).ok, false);
});

import { catalogPresetGate } from "./catalogPicker.ts";

test("preset gate: open without a bound preset, fail-closed when unresolvable", () => {
  assert.equal(catalogPresetGate({ presetBound: false, presetPlatform: null, optionPlatform: "windows" }), "open");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: null, optionPlatform: "windows" }), "unresolved");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "", optionPlatform: "macos" }), "unresolved");
});

test("preset gate: the preset's OS must match the option's platform", () => {
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Win32", optionPlatform: "windows" }), "match");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Windows", optionPlatform: "windows" }), "match");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "MacIntel", optionPlatform: "macos" }), "match");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "MacIntel", optionPlatform: "windows" }), "mismatch");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Linux armv8l", optionPlatform: "windows" }), "mismatch");
});

import { catalogOptionIsCurrent } from "./catalogPicker.ts";
import { parseUaConfig } from "../model/uaConfig.ts";
import { platformFieldsFromStored, serializedNavigatorPlatform, applyClientHintsPlatform } from "./platformFields.ts";

test("preset gate: an Android preset mismatches every desktop option", () => {
  // Both Android platform shapes: the OS label and the handset
  // navigator value Android presets actually carry.
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Android", optionPlatform: "windows" }), "mismatch");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Android", optionPlatform: "macos" }), "mismatch");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Linux armv8l", optionPlatform: "macos" }), "mismatch");
});

test("current identity: the full selection, release included, must match", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const chrome = find(res.options, "windows", "chrome", "158.0.0.0");
  assert.equal(catalogOptionIsCurrent(chrome.selection, chrome), true);
  // Same browser and version recorded under an OLDER release: not
  // current — the user can re-apply this release's entry.
  assert.equal(
    catalogOptionIsCurrent({ ...chrome.selection, catalog_release_id: "2026.11.24.1" }, chrome),
    false,
  );
  assert.equal(catalogOptionIsCurrent(null, chrome), false);
  assert.equal(
    catalogOptionIsCurrent({ ...chrome.selection, template_id: "facebook-android-fb4a-observed-2026-v1" }, chrome),
    false,
  );
});

test("integration: a pick changes exactly the four approved fields", async () => {
  const res = desktopCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const patch = catalogPickPatch({ ua_config: null }, find(res.options, "macos", "chrome", "158.0.0.0"));
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.deepEqual(
    Object.keys(patch).sort(),
    ["client_hints_platform", "navigator_platform", "ok", "ua_config", "user_agent"],
  );
});

test("integration: save and reload preserves the selection and platform mappings", async () => {
  const snapshot = await realSnapshot();
  const res = desktopCatalogOptions(catalogRead(snapshot), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  for (const platform of ["windows", "macos"] as const) {
    const patch = catalogPickPatch({ ua_config: null }, find(res.options, platform, "chrome", "158.0.0.0"));
    assert.equal(patch.ok, true);
    if (!patch.ok) return;
    // The stored shape the save produces (serialization leaves).
    const stored: any = {
      navigator: {
        user_agent: patch.user_agent,
        platform: serializedNavigatorPlatform(patch.navigator_platform, undefined),
      },
      client_hints: applyClientHintsPlatform(
        { brand_version: "158", platform_version: "10.0.0" },
        patch.client_hints_platform,
      ),
      ua_config: JSON.parse(JSON.stringify(patch.ua_config)),
    };
    // Reload: the form read and the provenance verification.
    const formFields = platformFieldsFromStored(stored);
    assert.equal(formFields.navigator_platform, patch.navigator_platform);
    assert.equal(formFields.client_hints_platform, patch.client_hints_platform);
    const cfg = parseUaConfig(stored.ua_config);
    assert.ok(cfg, "the reloaded ua_config parses");
    assert.equal(
      verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg, stored.navigator.user_agent).state,
      "verified",
    );
    const findings = validateUaConsistency({
      userAgent: stored.navigator.user_agent,
      profileOs: stored.navigator.platform,
      clientHints: stored.client_hints,
      uaConfig: cfg,
      engineMajor: 158,
    });
    assert.deepEqual(findings.filter((x) => x.severity === "error"), [], `${platform} reload validates clean`);
  }
});

test("preset gate: Android options accept Android presets and reject desktop presets", () => {
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Linux armv8l", optionPlatform: "android" }), "match");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Android", optionPlatform: "android" }), "match");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "Win32", optionPlatform: "android" }), "mismatch");
  assert.equal(catalogPresetGate({ presetBound: true, presetPlatform: "MacIntel", optionPlatform: "android" }), "mismatch");
});

import { androidCatalogOptions } from "./catalogPicker.ts";

const S24_CHROME_158_UA =
  "Mozilla/5.0 (Linux; Android 17; SM-S921B Build/S921BXXSIEZJ1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.8127.93 Mobile Safari/537.36";

test("android options: every catalog device, judged by the generator at the real engine", async () => {
  const res = androidCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.devices.length, 44);
  const s24 = res.devices.find((d) => d.deviceId === "galaxy-s24");
  assert.ok(s24);
  assert.equal(s24.deviceLabel, "Samsung Galaxy S24");
  assert.equal(s24.options.length, 20); // 4 browsers × 5 published versions

  const chrome158 = s24.options.find((o) => o.browserId === "chrome" && o.browserVersion === "158.0.8127.93");
  assert.equal(chrome158?.status, "eligible");
  assert.equal(chrome158?.ua, S24_CHROME_158_UA);
  assert.equal(chrome158?.selection.device_id, "galaxy-s24");

  const chrome159 = s24.options.find((o) => o.browserId === "chrome" && o.browserVersion === "159.0.8154.33");
  assert.equal(chrome159?.status, "rejected");
  assert.match(chrome159?.reason ?? "", /159/);

  const edge = s24.options.find((o) => o.browserId === "edge" && o.browserVersion === "158.0.4370.33");
  assert.equal(edge?.status, "not-applicable");
  assert.match(edge?.reason ?? "", /No Edge-to-Chromium engine mapping is recorded/);

  const firefox = s24.options.find((o) => o.browserId === "firefox" && o.browserVersion === "161.0");
  assert.equal(firefox?.status, "not-applicable");
});

test("android options: an unknown engine fails the enumeration closed", async () => {
  const res = androidCatalogOptions(catalogRead(await realSnapshot()), { ok: false, error: "engine unknown" });
  assert.equal(res.ok, false);
});

test("android pick: the patch carries the approved Android platform mappings", async () => {
  const res = androidCatalogOptions(catalogRead(await realSnapshot()), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const s24 = res.devices.find((d) => d.deviceId === "galaxy-s24");
  const chrome158 = s24?.options.find((o) => o.browserId === "chrome" && o.browserVersion === "158.0.8127.93");
  assert.ok(chrome158);
  const patch = catalogPickPatch({ ua_config: null }, chrome158);
  assert.equal(patch.ok, true);
  if (!patch.ok) return;
  assert.equal(patch.user_agent, S24_CHROME_158_UA);
  assert.equal(patch.navigator_platform, "Linux armv8l");
  assert.equal(patch.client_hints_platform, "Android");
  assert.equal(patch.ua_config.selected?.device_id, "galaxy-s24");
});

import { composeClientHints } from "./engineDefault.ts";

test("android interaction: pick, save, reopen — the device selection persists end to end", async () => {
  const snapshot = await realSnapshot();
  const res = androidCatalogOptions(catalogRead(snapshot), engine158);
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const s24 = res.devices.find((d) => d.deviceId === "galaxy-s24");
  const pick = s24?.options.find((o) => o.browserId === "chrome" && o.browserVersion === "158.0.8127.93");
  assert.ok(pick);
  const patch = catalogPickPatch({ ua_config: null }, pick);
  assert.equal(patch.ok, true);
  if (!patch.ok) return;

  // Save (new profile): serialization leaves + the Option 1 settlement.
  const hints = composeClientHints(undefined, {
    isNewProfile: true,
    userAgent: patch.user_agent,
    platformVersion: "",
    verifiedMajor: 158,
  });
  const stored: any = {
    navigator: {
      user_agent: patch.user_agent,
      platform: serializedNavigatorPlatform(patch.navigator_platform, undefined),
    },
    client_hints: applyClientHintsPlatform(hints, patch.client_hints_platform),
    ua_config: JSON.parse(JSON.stringify(patch.ua_config)),
  };
  assert.deepEqual(stored.client_hints, { platform: "Android", brand_version: "158" });

  // Reopen: mappings round-trip, provenance verifies, and the picker
  // marks the option current on the RIGHT device only.
  const formFields = platformFieldsFromStored(stored);
  assert.equal(formFields.navigator_platform, "Linux armv8l");
  assert.equal(formFields.client_hints_platform, "Android");
  const cfg = parseUaConfig(stored.ua_config);
  assert.ok(cfg);
  assert.equal(cfg.selected?.device_id, "galaxy-s24");
  assert.equal(
    verifyCatalogBaseline(catalogRead(snapshot), engine158, cfg, stored.navigator.user_agent).state,
    "verified",
  );
  assert.equal(catalogOptionIsCurrent(cfg.selected, pick), true);
  const otherDevice = res.devices.find((d) => d.deviceId !== "galaxy-s24");
  const sameBrowserOtherDevice = otherDevice?.options.find(
    (o) => o.browserId === "chrome" && o.browserVersion === "158.0.8127.93" && o.status === "eligible",
  );
  assert.ok(sameBrowserOtherDevice);
  assert.equal(catalogOptionIsCurrent(cfg.selected, sameBrowserOtherDevice), false);

  const findings = validateUaConsistency({
    userAgent: stored.navigator.user_agent,
    profileOs: stored.navigator.platform,
    clientHints: stored.client_hints,
    uaConfig: cfg,
    engineMajor: 158,
  });
  assert.deepEqual(findings.filter((x) => x.severity === "error"), []);
});
