import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateUaConsistency, parseUserAgent, type UaValidationInput } from "./uaConsistency.ts";

// The shared fixtures are the parity contract with the Rust validator
// (Phase 4.3c.3): same inputs, same findings, same order.
const fixtures = JSON.parse(
  readFileSync(new URL("./ua-validation-fixtures.json", import.meta.url), "utf8"),
) as { cases: { name: string; input: UaValidationInput; expect: { code: string; severity: string }[] }[] };

for (const c of fixtures.cases) {
  test(`fixture: ${c.name}`, () => {
    const got = validateUaConsistency(c.input).map((f) => ({ code: f.code, severity: f.severity }));
    assert.deepEqual(got, c.expect);
  });
}

test("parser: edge and opera are chromium with their engine major", () => {
  assert.equal(parseUserAgent("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0").family, "chromium");
  const opera = parseUserAgent("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/157.0.0.0 Safari/537.36 OPR/140.0.0.0");
  assert.equal(opera.family, "chromium");
  assert.equal(opera.major, 157);
});

test("parser: every iOS browser is webkit, version preserved (5.4.2.2)", () => {
  const crios = parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.8127.86 Mobile/15E148 Safari/604.1");
  assert.equal(crios.family, "webkit");
  assert.equal(crios.major, 158);
  assert.equal(crios.platform, "ios");
  const edgios = parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/158.0.4370.33 Mobile/15E148 Safari/605.1.15");
  assert.equal(edgios.family, "webkit");
  assert.equal(edgios.major, 158);
  const fxios = parseUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/161.0 Mobile/15E148 Safari/605.1.15");
  assert.equal(fxios.family, "webkit");
  assert.equal(fxios.major, 161);
  // Regression: the same brands off iOS keep their engine families.
  assert.equal(parseUserAgent("Mozilla/5.0 (Linux; Android 17; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.33 Mobile Safari/537.36").family, "chromium");
  assert.equal(parseUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0").family, "gecko");
});

test("every finding carries a human message", () => {
  for (const c of fixtures.cases) {
    for (const f of validateUaConsistency(c.input)) {
      assert.ok(f.message.length > 10, `${c.name}: ${f.code} message`);
    }
  }
});

import { normalizeOs } from "./uaConsistency.ts";

test("normalizeOs: Android handset platform strings are Android (Phase 5.4.4)", () => {
  assert.equal(normalizeOs("Linux armv8l"), "android");
  assert.equal(normalizeOs("Linux armv7l"), "android");
  assert.equal(normalizeOs("Android"), "android");
  assert.equal(normalizeOs("Linux x86_64"), "linux");
  assert.equal(normalizeOs("Win32"), "windows");
  assert.equal(normalizeOs("MacIntel"), "macos");
  assert.equal(normalizeOs(null), null);
});
