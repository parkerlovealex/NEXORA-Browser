import { test } from "node:test";
import assert from "node:assert/strict";
import { completePresetPatch, gpuOnlyPatch, presetChanges } from "./presetPatch.ts";
import { uaEditConfig } from "./uaOverride.ts";
import { validateUaConsistency } from "./uaConsistency.ts";
import { parseUaConfig, uaConfigForStored } from "../model/uaConfig.ts";

const UA_BEFORE =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
const UA_DONOR =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const form: any = {
  id: "p1",
  gpu_preset_id: "gpu-old",
  user_agent: UA_BEFORE,
  ua_config: { schema_version: 1, mode: "browser", selected: null, custom_override: true },
  hardware_concurrency: 4,
  device_memory: 8,
  platform_version: "10.0.0",
};
const GPU_OLD_LABEL = "Intel HD Graphics 4600";
const GPU_NEW_LABEL = "Intel HD Graphics 505";

const current: any = {
  id: "gpu-old",
  label: GPU_OLD_LABEL,
  platform: "Windows",
  payload: { navigator: { user_agent: UA_BEFORE }, screen: { width: 1920, height: 1080 }, client_hints: { platform_version: "10.0.0" } },
};
const donor: any = {
  id: "gpu-new",
  label: GPU_NEW_LABEL,
  platform: "Windows",
  payload: {
    navigator: { user_agent: UA_DONOR, hardware_concurrency: 8, device_memory: 16 },
    screen: { width: 1366, height: 768 },
    client_hints: { platform_version: "15.0.0" },
  },
};
const picks = { hardware_concurrency: 8, device_memory: 16, platform_version: "15.0.0" };

test("GPU-only selection: UA, ua_config and platform_version untouched", () => {
  const patch = gpuOnlyPatch(form, donor, picks);
  assert.equal("user_agent" in patch, false);
  assert.equal("ua_config" in patch, false);
  // platform_version feeds navigator data AND client hints at save time,
  // so it must not ride along with a GPU pick either.
  assert.equal("platform_version" in patch, false);
  assert.equal(patch.gpu_preset_id, "gpu-new");
  assert.equal(patch.hardware_concurrency, 8);
  assert.equal(patch.device_memory, 16);
  // Applied to the form, every identity input to serialization is
  // unchanged — so the serialized navigator.user_agent and client_hints
  // (both derived from these fields by toStored) are unchanged too.
  const after = { ...form, ...patch };
  assert.equal(after.user_agent, UA_BEFORE);
  assert.deepEqual(after.ua_config, form.ua_config);
  assert.equal(after.platform_version, form.platform_version);
});

test("OS-only selection (same GPU-only path): UA and platform_version unchanged", () => {
  const macDonor: any = {
    ...donor,
    id: "gpu-mac",
    platform: "macOS",
    payload: {
      navigator: { user_agent: UA_BEFORE, hardware_concurrency: 8, device_memory: 16 },
      screen: { width: 1512, height: 982 },
      client_hints: { platform_version: "14.5.0" },
    },
  };
  const after = { ...form, ...gpuOnlyPatch(form, macDonor, { hardware_concurrency: 8, device_memory: 16, platform_version: "14.5.0" }) };
  assert.equal(after.user_agent, UA_BEFORE);
  assert.equal(after.platform_version, form.platform_version);
  assert.deepEqual(after.ua_config, form.ua_config);
});

test("complete preset: every listed change applied in one patch", () => {
  const patch = completePresetPatch(form, donor, picks);
  assert.equal(patch.user_agent, UA_DONOR);
  assert.equal(patch.gpu_preset_id, "gpu-new");
  assert.equal(patch.hardware_concurrency, 8);
  assert.equal(patch.platform_version, "15.0.0");
});

test("confirmation preview: real before/after values for every touched field", () => {
  const rows = presetChanges(form, current, donor, picks);
  const byField = Object.fromEntries(rows.map((r) => [r.field, r]));
  assert.deepEqual(byField.gpu, { field: "gpu", current: GPU_OLD_LABEL, proposed: GPU_NEW_LABEL });
  assert.deepEqual(byField.platform, { field: "platform", current: "Windows", proposed: "Windows" });
  assert.equal(byField.userAgent.current, "Chrome 152 (macos)");
  assert.equal(byField.userAgent.proposed, "Chrome 158 (windows)");
  assert.equal(byField.platformVersion.proposed, "15.0.0");
  assert.equal(byField.cores.proposed, "8");
  assert.equal(byField.memory.proposed, "16 GB");
  assert.equal(byField.display.current, "1920×1080");
  assert.equal(byField.display.proposed, "1366×768");
});

test("cancellation is structural: no patch object is produced by the preview", () => {
  // presetChanges is read-only — it never mutates the form.
  const before = JSON.stringify(form);
  presetChanges(form, current, donor, picks);
  assert.equal(JSON.stringify(form), before);
});

const SELECTION_159 = {
  catalog_release_id: "2026.11.28.3",
  platform: "windows",
  device_id: null,
  browser_id: "chrome",
  browser_version: "159.0.8154.33",
  template_id: null,
};
const formWithOverride: any = {
  ...form,
  user_agent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.33 Safari/537.36",
  ua_config: {
    schema_version: 1, mode: "browser", selected: SELECTION_159, custom_override: true, origin: "donor",
    override_base: { user_agent: UA_DONOR, source: "donor" },
  },
};

test("complete preset confirm: override cleared, baseline removed, selection preserved", () => {
  const patch = completePresetPatch(formWithOverride, donor, picks);
  assert.equal(patch.user_agent, UA_DONOR);
  const cfg: any = patch.ua_config;
  assert.equal(cfg.custom_override, false);
  assert.equal(cfg.override_base, undefined);
  assert.deepEqual(cfg.selected, SELECTION_159);
  assert.equal(cfg.origin, "donor");
});

test("complete preset confirm: W3 is recomputed against the new effective UA", () => {
  const patch = completePresetPatch(formWithOverride, donor, picks);
  const after = { ...formWithOverride, ...patch };
  const findings = validateUaConsistency({ userAgent: after.user_agent, uaConfig: after.ua_config, engineMajor: 158 });
  // The selection still names Chrome 159; the effective UA is now the
  // preset's 158 — the mismatch must surface as W3, not stay hidden
  // behind the old override.
  assert.ok(findings.some((x) => x.code === "W3" && x.severity === "warning"));
  assert.ok(!findings.some((x) => x.code === "W4"));
});

test("complete preset: computing the patch mutates nothing (cancel leaves the form unchanged)", () => {
  const snapshot = JSON.parse(JSON.stringify(formWithOverride));
  completePresetPatch(formWithOverride, donor, picks);
  presetChanges(formWithOverride, current, donor, picks);
  assert.deepEqual(formWithOverride, snapshot);
});

test("complete preset confirm without an override fabricates no override state", () => {
  const plain: any = { ...form, ua_config: { schema_version: 1, mode: "browser", selected: null, custom_override: false } };
  const patch = completePresetPatch(plain, donor, picks);
  assert.equal(patch.ua_config, plain.ua_config);
  const noCfg: any = { ...form, ua_config: null };
  assert.equal(completePresetPatch(noCfg, donor, picks).ua_config, null);
});

test("after a preset confirm, the next manual edit captures the preset UA as its baseline", () => {
  const patch = completePresetPatch(formWithOverride, donor, picks);
  const after = { ...formWithOverride, ...patch };
  const edited = uaEditConfig(after.ua_config, after.user_agent, "donor", false);
  assert.equal(edited?.custom_override, true);
  assert.deepEqual(edited?.override_base, { user_agent: UA_DONOR, source: "donor" });
});

test("preset-confirmed state survives save and reload", () => {
  const patch = completePresetPatch(formWithOverride, donor, picks);
  const after = { ...formWithOverride, ...patch };
  const stored = uaConfigForStored(after.ua_config, { ua_config: formWithOverride.ua_config });
  const reloaded = parseUaConfig(JSON.parse(JSON.stringify(stored)));
  assert.equal(reloaded?.custom_override, false);
  assert.equal(reloaded?.override_base, undefined);
  assert.deepEqual(reloaded?.selected, SELECTION_159);
});

test("complete preset: platform fields follow the donor, no stale catalog values", () => {
  const formCatalog: any = {
    ...form,
    navigator_platform: "Win32",
    client_hints_platform: "Windows",
  };
  const macDonor: any = {
    id: "gpu-mac",
    label: GPU_NEW_LABEL,
    platform: "macOS",
    payload: {
      navigator: { user_agent: UA_BEFORE, hardware_concurrency: 8, device_memory: 8 },
      screen: { width: 1440, height: 900 },
      client_hints: { platform_version: "14.6.1" },
    },
  };
  const patch = completePresetPatch(formCatalog, macDonor, {});
  assert.equal(patch.navigator_platform, "MacIntel");
  assert.equal(patch.client_hints_platform, "macOS");
});

test("complete preset: the donor payload's own platform values win over the OS mapping", () => {
  const donorWithPlatform: any = {
    id: "gpu-win",
    label: GPU_OLD_LABEL,
    platform: "Windows",
    payload: {
      navigator: { user_agent: UA_DONOR, platform: "Win32" },
      client_hints: { platform: "Windows", platform_version: "15.0.0" },
    },
  };
  const patch = completePresetPatch(form, donorWithPlatform, {});
  assert.equal(patch.navigator_platform, "Win32");
  assert.equal(patch.client_hints_platform, "Windows");
});

test("GPU-only selection: platform fields untouched", () => {
  const patch = gpuOnlyPatch(form, donor, picks);
  assert.equal("navigator_platform" in patch, false);
  assert.equal("client_hints_platform" in patch, false);
});

test("confirmation preview: the two platform fields appear with real before/after values", () => {
  const formCatalog: any = {
    ...form,
    navigator_platform: "Win32",
    client_hints_platform: "Windows",
  };
  const macDonor: any = {
    id: "gpu-mac",
    label: GPU_NEW_LABEL,
    platform: "macOS",
    payload: {
      navigator: { user_agent: UA_BEFORE, hardware_concurrency: 8, device_memory: 8 },
      screen: { width: 1440, height: 900 },
      client_hints: { platform_version: "14.6.1" },
    },
  };
  const rows = presetChanges(formCatalog, null, macDonor, {});
  const nav = rows.find((r) => r.field === "navigatorPlatform");
  const hints = rows.find((r) => r.field === "clientHintsPlatform");
  assert.ok(nav && hints, "both platform rows are listed");
  assert.equal(nav.current, "Win32");
  assert.equal(nav.proposed, "MacIntel");
  assert.equal(hints.current, "Windows");
  assert.equal(hints.proposed, "macOS");
});
