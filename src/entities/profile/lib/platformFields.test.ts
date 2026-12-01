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

import { defaultClientHints } from "./engineDefault.ts";
import { platformFieldsFromStored, serializedNavigatorPlatform } from "./platformFields.ts";

/** Phase 5.4.3.2 serialization coverage (GPT's five cases), composed
 *  from the exact leaves form.ts delegates to: platformFieldsFromStored
 *  (fromStored), serializedNavigatorPlatform + applyClientHintsPlatform
 *  (toStored), defaultClientHints (the new-profile derivation). */

test("serialization 1: an unrelated save preserves the stored platform values", () => {
  const stored: any = {
    navigator: { user_agent: "Mozilla/5.0", platform: "MacIntel" },
    client_hints: { platform: "macOS", brand_version: "152" },
  };
  const form = platformFieldsFromStored(stored);
  assert.equal(serializedNavigatorPlatform(form.navigator_platform, stored.navigator.platform), "MacIntel");
  assert.deepEqual(applyClientHintsPlatform(stored.client_hints, form.client_hints_platform), stored.client_hints);
});

test("serialization 2: a catalog selection writes the approved mappings", () => {
  const fields = platformFieldsForOs("windows");
  assert.ok(fields);
  assert.equal(serializedNavigatorPlatform(fields.navigatorPlatform, "MacIntel"), "Win32");
  const hints = applyClientHintsPlatform({ platform: "macOS", brand_version: "152" }, fields.clientHintsPlatform);
  assert.equal(hints?.platform, "Windows");
});

test("serialization 3: an existing profile without hints receives none", () => {
  assert.equal(applyClientHintsPlatform(undefined, "Windows"), undefined);
  assert.equal(serializedNavigatorPlatform("", undefined), undefined);
});

test("serialization 4: a new profile derives normal hints and the mapping applies", () => {
  const derived = defaultClientHints("windows", 158);
  assert.equal(derived.platform, "Windows");
  const applied = applyClientHintsPlatform({ ...derived }, platformFieldsForOs("windows")!.clientHintsPlatform);
  assert.equal(applied?.platform, "Windows");
  assert.equal((applied as any)?.brand_version, "158");
});

test("serialization 5: donor platform values take precedence over stored ones", () => {
  // The complete-preset patch writes the donor's values into the form
  // fields (covered in presetPatch.test.ts); serialization then prefers
  // the form value over the previously stored one.
  assert.equal(serializedNavigatorPlatform("MacIntel", "Win32"), "MacIntel");
  const hints = applyClientHintsPlatform({ platform: "Windows", brand_version: "158" }, "macOS");
  assert.equal(hints?.platform, "macOS");
  assert.equal(hints?.brand_version, "158");
});
