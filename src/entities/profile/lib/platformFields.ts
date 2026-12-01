import { normalizeOs } from "./uaConsistency.ts";

/** Platform field values per OS (Phase 5.4.3.1 audit, approved by GPT in
 *  the 5.4.3.1 acceptance). navigator.platform and client_hints.platform
 *  are DIFFERENT vocabularies for the same OS and must never be
 *  conflated:
 *    OS       navigator.platform   client_hints.platform
 *    windows  Win32                Windows
 *    macos    MacIntel             macOS
 *    android  Linux armv8l         Android
 *    linux    Linux x86_64         Linux
 *  The desktop rows are the canonical in-repository evidence (imported
 *  fingerprints, engineDefault's HINTS_PLATFORM, dev mock fixtures); the
 *  Android row is the handset evidence from the same fixtures, reserved
 *  for Phase 5.4.4's picker but already the value complete presets carry.
 *  Pure leaf module. */

export interface PlatformFields {
  navigatorPlatform: string;
  clientHintsPlatform: string;
}

const BY_OS: Record<string, PlatformFields> = {
  windows: { navigatorPlatform: "Win32", clientHintsPlatform: "Windows" },
  macos: { navigatorPlatform: "MacIntel", clientHintsPlatform: "macOS" },
  android: { navigatorPlatform: "Linux armv8l", clientHintsPlatform: "Android" },
  linux: { navigatorPlatform: "Linux x86_64", clientHintsPlatform: "Linux" },
};

/** The platform fields for an OS label from any surface (catalog
 *  platform id, donor OS label, stored platform string), or null when
 *  the OS is unknown — callers leave the stored fields untouched rather
 *  than guess. */
export function platformFieldsForOs(os: string | null | undefined): PlatformFields | null {
  // A handset's navigator.platform ("Linux armv8l") names Android, not
  // desktop Linux — the arm marker decides before the generic rule.
  if (typeof os === "string" && /armv/i.test(os)) return BY_OS.android;
  const normalized = normalizeOs(os ?? null);
  return normalized ? (BY_OS[normalized] ?? null) : null;
}

/** Apply a client-hints platform to an EXISTING hints object (Phase
 *  5.4.3.2 rule): every other property survives, and when there is no
 *  hints object — or no platform to apply — the input is returned
 *  unchanged; an object is never manufactured here. */
export function applyClientHintsPlatform<T extends Record<string, unknown>>(
  hints: T | null | undefined,
  platform: string,
): T | null | undefined {
  if (!platform || !hints) return hints;
  return { ...hints, platform };
}

/** The form's platform fields as read from a stored profile (Phase
 *  5.4.3.2 serialization): absent values become empty strings, so an
 *  unrelated save round-trips exactly what was stored. */
export function platformFieldsFromStored(stored: any): {
  navigator_platform: string;
  client_hints_platform: string;
} {
  return {
    navigator_platform: typeof stored?.navigator?.platform === "string" ? stored.navigator.platform : "",
    client_hints_platform: typeof stored?.client_hints?.platform === "string" ? stored.client_hints.platform : "",
  };
}

/** The navigator.platform a save writes (Phase 5.4.3.2 serialization):
 *  the form's explicit value wins (a catalog pick's or donor's
 *  mapping); an empty form value preserves the previously stored one;
 *  neither means the field stays absent. */
export function serializedNavigatorPlatform(
  formValue: string,
  prevValue: unknown,
): string | undefined {
  if (formValue) return formValue;
  return typeof prevValue === "string" && prevValue ? prevValue : undefined;
}
