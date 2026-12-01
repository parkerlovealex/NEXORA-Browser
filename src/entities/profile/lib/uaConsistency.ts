import type { UaConfig } from "../model/types";

/** Shared User Agent consistency validation (Phase 4.3c.2). Pure and
 *  deterministic: the same rules are implemented authoritatively in Rust
 *  (Phase 4.3c.3), and both implementations are tested against the shared
 *  fixtures in `ua-validation-fixtures.json` — they must agree exactly.
 *
 *  Inputs are plain data. The engine descriptor is supplied by the caller
 *  from trusted local runtime information; this module never fetches or
 *  guesses an engine version.
 *
 *  Findings, in stable order:
 *    H1 UA cannot be parsed (no recognizable browser token)
 *    H2 effective UA engine major ≠ installed engine major
 *       (manual overrides are exempt, per the approved D1 safeguards;
 *       iOS-platform UAs are exempt — every iOS browser is WebKit)
 *    H3 UA platform token contradicts the profile's OS
 *    H4 client-hints platform contradicts the profile's OS
 *    F1 browser family cannot back a Chromium live runtime
 *       (Firefox/Gecko, Safari/WebKit selections; error unless the value
 *       is an explicit manual override, where it is a warning)
 *
 *  iOS classification (Phase 5.4.2.2): on iOS every browser runs WebKit,
 *  whatever its brand token says, so CriOS, EdgiOS and FxiOS user agents
 *  classify as WebKit with their parsed version number preserved. An iOS
 *  UA therefore draws F1 (laboratory/export only), never H2.
 *    W1 client hints inconsistent with the effective UA
 *    W2 implausible platform/display combination
 *    W3 selected catalog version differs from the effective UA
 *    W4 manual override active
 */

export type UaFindingCode = "H1" | "H2" | "H3" | "H4" | "F1" | "W1" | "W2" | "W3" | "W4";
export type UaFinding = { code: UaFindingCode; severity: "error" | "warning"; message: string };

export type UaValidationInput = {
  userAgent: string;
  clientHints?: Record<string, any> | null;
  uaConfig?: UaConfig | null;
  /** The OS the profile claims (its selected platform / GPU preset OS):
   *  "windows" | "macos" | "linux" | "android" | "ios" | null. */
  profileOs?: string | null;
  /** Installed engine major from the trusted local runtime; null = unknown. */
  engineMajor?: number | null;
  screen?: { w: number; h: number } | null;
};

export type ParsedUa = {
  family: "chromium" | "gecko" | "webkit" | null;
  major: number | null;
  platform: "windows" | "macos" | "linux" | "android" | "ios" | null;
  mobile: boolean;
};

const majorOf = (v: string | null | undefined): number | null => {
  if (!v) return null;
  const m = /^(\d+)/.exec(v);
  return m ? parseInt(m[1], 10) : null;
};

export function parseUserAgent(ua: string): ParsedUa {
  const s = typeof ua === "string" ? ua : "";
  let platform: ParsedUa["platform"] = null;
  if (/Windows NT/.test(s)) platform = "windows";
  else if (/Android/.test(s)) platform = "android";
  else if (/iPhone|iPad|iPod/.test(s)) platform = "ios";
  else if (/Macintosh|Mac OS X/.test(s)) platform = "macos";
  else if (/Linux/.test(s)) platform = "linux";
  let family: ParsedUa["family"] = null;
  let major: number | null = null;
  const chrome = /(?:Chrome|Chromium|CriOS)\/(\d+)/.exec(s);
  const edge = /Edg(?:A|iOS)?\/(\d+)/.exec(s);
  const opera = /OPR\/(\d+)/.exec(s);
  const firefox = /(?:Firefox|FxiOS)\/(\d+)/.exec(s);
  if (chrome || edge || opera) {
    family = "chromium";
    major = parseInt((chrome ?? edge ?? opera)![1], 10);
  } else if (firefox) {
    family = "gecko";
    major = parseInt(firefox[1], 10);
  } else if (/Safari\/\d+/.test(s) && /Version\/\d+/.test(s)) {
    family = "webkit";
    major = majorOf(/Version\/(\d+)/.exec(s)?.[1]);
  }
  // iOS rule (Phase 5.4.2.2): every browser on iOS runs WebKit, whatever
  // its brand token says — CriOS, EdgiOS and FxiOS included. Only the
  // family changes; the parsed version number is preserved.
  if (platform === "ios" && family !== null) family = "webkit";
  return { family, major, platform, mobile: /Mobile/.test(s) || platform === "android" || platform === "ios" };
}

/** Normalize an OS label from any surface (preset platform strings, catalog
 *  platform ids, client-hints platform values) to the validator's set. */
export function normalizeOs(v: string | null | undefined): UaValidationInput["profileOs"] {
  if (!v) return null;
  const s = v.toLowerCase();
  if (s.includes("win")) return "windows";
  if (s.includes("mac") || s.includes("darwin") || s.includes("osx")) return "macos";
  if (s.includes("android")) return "android";
  // Android handsets report "Linux armv8l" (Phase 5.4.4): the armv
  // marker means Android here — the app's other surfaces
  // (platformFields, matchesOs) already read it that way — and it must
  // be recognized before the generic Linux branch, or an Android
  // profile's OS normalizes to linux and contradicts its own UA (H3/H4).
  if (s.includes("armv")) return "android";
  if (s.includes("ios") || s.includes("iphone") || s.includes("ipad")) return "ios";
  if (s.includes("linux")) return "linux";
  return null;
}

export function validateUaConsistency(input: UaValidationInput): UaFinding[] {
  const findings: UaFinding[] = [];
  const err = (code: UaFindingCode, message: string) => findings.push({ code, severity: "error", message });
  const warn = (code: UaFindingCode, message: string) => findings.push({ code, severity: "warning", message });

  const ua = typeof input.userAgent === "string" ? input.userAgent : "";
  const parsed = parseUserAgent(ua);
  const cfg = input.uaConfig ?? null;
  const override = cfg?.custom_override === true;
  const profileOs = normalizeOs(input.profileOs ?? cfg?.selected?.platform ?? null);
  const hints = input.clientHints ?? null;
  const hintsOs = normalizeOs(typeof hints?.platform === "string" ? hints.platform : null);

  if (!ua || parsed.family === null) {
    err("H1", "The user agent cannot be parsed: no recognizable browser token.");
    return findings;
  }
  if (input.engineMajor != null && !override && parsed.family === "chromium" && parsed.platform !== "ios" && parsed.major !== input.engineMajor) {
    err("H2", `The user agent's engine major (${parsed.major ?? "unknown"}) does not match the installed engine (${input.engineMajor}).`);
  }
  if (profileOs && parsed.platform && parsed.platform !== profileOs) {
    err("H3", `The user agent claims ${parsed.platform} but the profile's OS is ${profileOs}.`);
  }
  if (profileOs && hintsOs && hintsOs !== profileOs) {
    err("H4", `The client hints claim ${hintsOs} but the profile's OS is ${profileOs}.`);
  }
  const selectedBrowser = cfg?.selected?.browser_id ?? null;
  const familyBlocked =
    parsed.family === "gecko" || parsed.family === "webkit" || selectedBrowser === "firefox" || selectedBrowser === "safari";
  if (familyBlocked) {
    const msg = "This browser family cannot back a Chromium live runtime; it is available for laboratory/export use only.";
    if (override) warn("F1", msg);
    else err("F1", msg);
  }
  if (hints) {
    const brandMajor = majorOf(typeof hints.brand_version === "string" ? hints.brand_version : null);
    if (brandMajor != null && parsed.major != null && brandMajor !== parsed.major) {
      warn("W1", "The client hints' brand version does not match the user agent.");
    } else if (hintsOs && parsed.platform && hintsOs !== parsed.platform) {
      warn("W1", "The client hints' platform does not match the user agent.");
    }
  }
  if (input.screen && profileOs) {
    const desktopSized = input.screen.w >= 1600 && input.screen.h >= 1000;
    if ((profileOs === "android" || profileOs === "ios") && desktopSized && !/Mobile/.test(ua)) {
      warn("W2", "A phone/tablet platform with a large desktop display and a non-mobile user agent is implausible.");
    }
  }
  const selectedMajor = majorOf(cfg?.selected?.browser_version);
  if (selectedMajor != null && parsed.major != null && selectedMajor !== parsed.major) {
    warn("W3", `The selected catalog version (major ${selectedMajor}) differs from the effective user agent (major ${parsed.major}).`);
  }
  if (override) {
    warn("W4", "A manual user-agent override is active; the catalog selection is preserved alongside it.");
  }
  return findings;
}
