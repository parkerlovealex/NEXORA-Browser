/** Engine-derived creation defaults (Phase 4.3c.4). Pure leaf module. *
 *  A new profile starts from the ACTUAL engine default: a reduced-token
 *  Chromium UA whose major comes from the installed engine descriptor
 *  (the Rust runtime's own record, surfaced to the UI through the GPU-caps
 *  probe). No full build is ever fabricated — the token is always the
 *  reduced `<major>.0.0.0` form, exactly what the runtime's own migration
 *  writes. The website catalog's latest version is never used here. */

/// Documented fallback when the runtime has not reported an engine yet.
/// Mirrors the compiled-in CHROMIUM_VERSION in src-tauri/src/runtime.rs;
/// if that constant ever changes, change this with it.
export const FALLBACK_ENGINE_MAJOR = 158;

import { parseUserAgent } from "./uaConsistency.ts";

export type DesktopOs = "windows" | "macos" | "linux";

/** An OS a Client Hints object can name: the desktop set plus Android
 *  (Phase 5.4.4, Option 1). Android has no engine-default UA template —
 *  this type feeds only the hints derivation. */
export type ClientHintsOs = DesktopOs | "android";

const UA_TEMPLATES: Record<DesktopOs, string> = {
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
  macos:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
  linux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Safari/537.36",
};

const HINTS_PLATFORM: Record<ClientHintsOs, string> = {
  windows: "Windows",
  macos: "macOS",
  linux: "Linux",
  android: "Android",
};

function saneMajor(major: number | null | undefined): number {
  return typeof major === "number" && Number.isFinite(major) && major > 0
    ? Math.floor(major)
    : FALLBACK_ENGINE_MAJOR;
}

/// The engine-default UA for a desktop OS at an engine major (reduced
/// token only — never a fabricated full build).
export function engineDefaultUa(os: DesktopOs, major?: number | null): string {
  return UA_TEMPLATES[os].replace("{major}", String(saneMajor(major)));
}

/// The major of a full engine version string ("158.0.8127.36" → 158), or
/// null when the runtime has not reported one.
export function engineMajorFromVersion(version?: string | null): number | null {
  if (!version) return null;
  const m = /^(\d+)/.exec(version.trim());
  return m ? Number(m[1]) : null;
}

/// Consistent client-hints defaults for a fresh profile: the platform of
/// the selected OS and the engine major as brand_version. Deliberately
/// absent: brand_full_version and GREASE brands — neither may be claimed
/// without trustworthy installed-build information, which this layer does
/// not have; the runtime supplies them at launch from local state.
export function defaultClientHints(
  os: ClientHintsOs,
  major?: number | null,
  platformVersion?: string,
): { platform: string; brand_version: string; platform_version?: string } {
  return {
    platform: HINTS_PLATFORM[os],
    brand_version: String(saneMajor(major)),
    ...(platformVersion ? { platform_version: platformVersion } : {}),
  };
}

/// The new-profile Client Hints derivation (Phase 4.3c.4; Android added
/// in Phase 5.4.4 under the approved Option 1): consistent defaults read
/// from the profile's EFFECTIVE user agent — its platform and its own
/// major as brand_version. Nothing else is claimed: no brand_full_version,
/// no GREASE brands, and never a version manufactured from the compiled-in
/// engine constant — a UA whose major cannot be parsed derives NOTHING,
/// and a non-Chromium UA (an Android Firefox, an iOS WebKit UA) derives
/// nothing either. The caller (form.ts toStored) applies this only to a
/// brand-new profile that carries no donor hints; existing profiles are
/// never rewritten by it.
///
/// `verifiedMajor` is the engine major the runtime actually reported
/// (null when it has not reported, undefined when the caller cannot say).
/// The one untrustworthy input is the engine-default UA at the FALLBACK
/// major: when the runtime never reported, that reduced-token default's
/// version is a documented placeholder, not a measurement, and it must
/// not harden into a brand_version (Phase 5.4.4.2 correction). The same
/// bytes WITH a reported major are verified and derive normally.
export function derivedClientHintsForNewProfile(
  userAgent: string,
  platformVersion?: string,
  verifiedMajor?: number | null,
): { platform: string; brand_version: string; platform_version?: string } | null {
  const parsed = parseUserAgent(userAgent);
  if (parsed.family !== "chromium" || parsed.major === null) return null;
  if (
    parsed.platform !== "windows" &&
    parsed.platform !== "macos" &&
    parsed.platform !== "linux" &&
    parsed.platform !== "android"
  ) {
    return null;
  }
  if (
    verifiedMajor === null &&
    parsed.platform !== "android" &&
    userAgent === engineDefaultUa(parsed.platform, FALLBACK_ENGINE_MAJOR)
  ) {
    return null;
  }
  return defaultClientHints(parsed.platform, parsed.major, platformVersion);
}

export type ClientHintsRecord = {
  platform?: string;
  brand_version?: string;
  platform_version?: string;
  [key: string]: unknown;
};

/// The Client Hints settlement toStored performs (Phase 5.4.4.2
/// correction): donor/stored hints are preserved; a brand-new profile
/// with no hints yet derives them from its effective UA; an explicit
/// platform version then composes ON TOP — it never replaces the
/// derivation. (The previous ordering stamped the platform version
/// first, which created a hints object early and silently suppressed
/// the derivation, leaving a profile with a platform version but no
/// brand version.) The explicit hints-platform application stays in
/// form.ts, after this settlement, exactly as before.
export function composeClientHints(
  existing: ClientHintsRecord | undefined,
  input: {
    isNewProfile: boolean;
    userAgent: string;
    platformVersion: string;
    verifiedMajor?: number | null;
  },
): ClientHintsRecord | undefined {
  let hints = existing;
  if (input.isNewProfile && !hints) {
    const derived = derivedClientHintsForNewProfile(
      input.userAgent,
      input.platformVersion || undefined,
      input.verifiedMajor,
    );
    if (derived) hints = derived;
  }
  if (input.platformVersion) {
    hints = { ...(hints || {}), platform_version: input.platformVersion };
  }
  return hints;
}
