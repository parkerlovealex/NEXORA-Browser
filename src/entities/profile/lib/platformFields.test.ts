import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClientHintsPlatform, platformFieldsForOs } from "./platformFields.ts";

/** Phase 5.4.3.2: the approved platform mappings and the client-hints
 *  application rule. (form.ts itself is not importable by the node test
 *  runner — pre-existing extensionless imports — so the hints behavior
 *  toStored relies on is pinned here at the leaf it delegates to.) */

test("the approved desktop mappings, per field vocabulary", () => {
  assert.deepEqual(platformFieldsForOs("windows"), { navigatorPlatform: "Win32", clientHintsPlatform: "Windows" });
  assert.deepEqual(platformFieldsForOs("macos"), { navigatorPlatform: "MacIntel", clientHintsPlatform: "macOS" });
});

test("OS labels from any surface normalize to the same fields", () => {
  assert.deepEqual(platformFieldsForOs("Win32"), platformFieldsForOs("windows"));
  assert.deepEqual(platformFieldsForOs("MacIntel"), platformFieldsForOs("macOS"));
  assert.deepEqual(platformFieldsForOs("Linux armv8l"), { navigatorPlatform: "Linux armv8l", clientHintsPlatform: "Android" });
  assert.equal(platformFieldsForOs("amiga"), null);
  assert.equal(platformFieldsForOs(null), null);
});

test("client-hints platform update preserves every other property", () => {
  const hints = { platform: "macOS", brand_version: "152", platform_version: "14.6.1", mobile: false };
  const out = applyClientHintsPlatform(hints, "Windows");
  assert.deepEqual(out, { platform: "Windows", brand_version: "152", platform_version: "14.6.1", mobile: false });
});

test("no hints object is manufactured and empty platforms change nothing", () => {
  assert.equal(applyClientHintsPlatform(undefined, "Windows"), undefined);
  assert.equal(applyClientHintsPlatform(null, "Windows"), null);
  const hints = { platform: "macOS" };
  assert.equal(applyClientHintsPlatform(hints, ""), hints);
});
