import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FALLBACK_ENGINE_MAJOR,
  defaultClientHints,
  engineDefaultUa,
  engineMajorFromVersion,
} from "./engineDefault.ts";
import { parseUserAgent } from "./uaConsistency.ts";

test("Windows engine 158: Windows tokens, Chrome 158", () => {
  const ua = engineDefaultUa("windows", 158);
  assert.ok(ua.includes("(Windows NT 10.0; Win64; x64)"));
  assert.ok(ua.includes("Chrome/158.0.0.0"));
  assert.equal(parseUserAgent(ua).platform, "windows");
  assert.equal(parseUserAgent(ua).major, 158);
});

test("macOS engine 158: macOS tokens, Chrome 158", () => {
  const ua = engineDefaultUa("macos", 158);
  assert.ok(ua.includes("(Macintosh; Intel Mac OS X 10_15_7)"));
  assert.ok(ua.includes("Chrome/158.0.0.0"));
  assert.equal(parseUserAgent(ua).platform, "macos");
});

test("Linux engine 158: Linux tokens, Chrome 158", () => {
  const ua = engineDefaultUa("linux", 158);
  assert.ok(ua.includes("(X11; Linux x86_64)"));
  assert.ok(ua.includes("Chrome/158.0.0.0"));
  assert.equal(parseUserAgent(ua).platform, "linux");
});

test("unknown engine build: reduced token only, never a fabricated full version", () => {
  for (const os of ["windows", "macos", "linux"] as const) {
    const ua = engineDefaultUa(os, null);
    assert.ok(ua.includes(`Chrome/${FALLBACK_ENGINE_MAJOR}.0.0.0`), ua);
    assert.ok(!/\d+\.\d+\.\d+\.\d{2,}/.test(ua.replace(`Chrome/${FALLBACK_ENGINE_MAJOR}.0.0.0`, "")), ua);
  }
  assert.equal(engineMajorFromVersion("158.0.8127.36"), 158);
  assert.equal(engineMajorFromVersion(""), null);
  assert.equal(engineMajorFromVersion(undefined), null);
  assert.equal(engineMajorFromVersion("not-a-version"), null);
});

test("client hints: consistent with the effective UA, nothing untrusted claimed", () => {
  const hints = defaultClientHints("windows", 158);
  assert.deepEqual(hints, { platform: "Windows", brand_version: "158" });
  assert.equal("brand_full_version" in hints, false);
  assert.equal("brands" in hints, false);
  const withPv = defaultClientHints("macos", 158, "14.5.0");
  assert.equal(withPv.platform, "macOS");
  assert.equal(withPv.platform_version, "14.5.0");
});
