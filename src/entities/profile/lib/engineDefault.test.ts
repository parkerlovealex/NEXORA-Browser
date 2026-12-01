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

import { derivedClientHintsForNewProfile } from "./engineDefault.ts";

test("derived hints: a new Android Chrome profile derives Android hints from its UA (5.4.4 Option 1)", () => {
  assert.deepEqual(
    derivedClientHintsForNewProfile(
      "Mozilla/5.0 (Linux; Android 17; SM-S921B Build/S921BXXSIEZJ1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.33 Mobile Safari/537.36",
    ),
    { platform: "Android", brand_version: "159" },
  );
});

test("derived hints: non-Chromium and unparseable UAs derive nothing — no brand is ever invented", () => {
  // Android Firefox (Gecko): no Chromium brand information.
  assert.equal(
    derivedClientHintsForNewProfile(
      "Mozilla/5.0 (Android 17; Mobile; rv:161.0) Gecko/161.0 Firefox/161.0",
    ),
    null,
  );
  // iOS WebKit: not Chromium.
  assert.equal(
    derivedClientHintsForNewProfile(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/158.0.8127.86 Mobile/15E148 Safari/604.1",
    ),
    null,
  );
  // Unparseable: no major can be read, so no brand_version is manufactured.
  assert.equal(derivedClientHintsForNewProfile("not a user agent"), null);
});

test("derived hints: desktop derivation is unchanged", () => {
  assert.deepEqual(
    derivedClientHintsForNewProfile(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
    ),
    { platform: "Windows", brand_version: "158" },
  );
  assert.deepEqual(
    derivedClientHintsForNewProfile(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
      "10.0.0",
    ),
    { platform: "macOS", brand_version: "158", platform_version: "10.0.0" },
  );
});

import { composeClientHints } from "./engineDefault.ts";

const ANDROID_CHROME_159 =
  "Mozilla/5.0 (Linux; Android 17; SM-S921B Build/S921BXXSIEZJ1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.33 Mobile Safari/537.36";

test("derived hints: the unverified fallback default never becomes a brand version (5.4.4.2 correction 1)", () => {
  // The actual new-profile default path with an unavailable engine
  // descriptor: defaultForm's UA is the fallback reduced-token default.
  const fallbackUa = engineDefaultUa("macos", null);
  assert.equal(derivedClientHintsForNewProfile(fallbackUa, undefined, null), null);
  // The same bytes with a REPORTED major are verified and derive.
  assert.deepEqual(derivedClientHintsForNewProfile(fallbackUa, undefined, 158), {
    platform: "macOS",
    brand_version: "158",
  });
  // A catalog-picked Android UA is not the fallback default: it derives
  // even while the descriptor is unreported (its version is the pick's).
  assert.deepEqual(derivedClientHintsForNewProfile(ANDROID_CHROME_159, undefined, null), {
    platform: "Android",
    brand_version: "159",
  });
});

test("compose: an explicit platform version composes with the derivation (5.4.4.2 correction 2)", () => {
  assert.deepEqual(
    composeClientHints(undefined, {
      isNewProfile: true,
      userAgent: ANDROID_CHROME_159,
      platformVersion: "17.0",
      verifiedMajor: 159,
    }),
    { platform: "Android", brand_version: "159", platform_version: "17.0" },
  );
});

test("compose: donor hints win and existing hint-less profiles are never manufactured", () => {
  const donor = { platform: "Windows", brand_version: "140" };
  assert.deepEqual(
    composeClientHints(donor, {
      isNewProfile: true,
      userAgent: ANDROID_CHROME_159,
      platformVersion: "17.0",
      verifiedMajor: 159,
    }),
    { platform: "Windows", brand_version: "140", platform_version: "17.0" },
  );
  // Existing profile, no hints, no platform version: stays absent.
  assert.equal(
    composeClientHints(undefined, {
      isNewProfile: false,
      userAgent: ANDROID_CHROME_159,
      platformVersion: "",
      verifiedMajor: 159,
    }),
    undefined,
  );
  // Existing profile with only a platform version: exactly today's shape.
  assert.deepEqual(
    composeClientHints(undefined, {
      isNewProfile: false,
      userAgent: ANDROID_CHROME_159,
      platformVersion: "17.0",
      verifiedMajor: 159,
    }),
    { platform_version: "17.0" },
  );
  // Android Firefox through the composition still derives no brand.
  assert.equal(
    composeClientHints(undefined, {
      isNewProfile: true,
      userAgent: "Mozilla/5.0 (Android 17; Mobile; rv:161.0) Gecko/161.0 Firefox/161.0",
      platformVersion: "",
      verifiedMajor: 161,
    }),
    undefined,
  );
});
