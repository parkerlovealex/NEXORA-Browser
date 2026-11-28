import { test } from "node:test";
import assert from "node:assert/strict";
import { completePresetPatch, gpuOnlyPatch, presetChanges } from "./presetPatch.ts";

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

test("GPU-only selection: UA and ua_config untouched", () => {
  const patch = gpuOnlyPatch(form, donor, picks);
  assert.equal("user_agent" in patch, false);
  assert.equal("ua_config" in patch, false);
  assert.equal(patch.gpu_preset_id, "gpu-new");
  assert.equal(patch.hardware_concurrency, 8);
  assert.equal(patch.device_memory, 16);
  assert.equal(patch.platform_version, "15.0.0");
  // Applying it to the form leaves the identity alone.
  const after = { ...form, ...patch };
  assert.equal(after.user_agent, UA_BEFORE);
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
