/** Fingerprint preset application (Phase 4.3c.5). Pure leaf module.
 *
 *  Two different operations that used to be one silent one:
 *  - a GPU pick is GPU-ONLY: it patches the preset id and the drawn
 *    hardware values (cores, memory), and nothing else — the user agent,
 *    ua_config, platform_version and therefore the client hints all keep
 *    their existing values byte-for-byte;
 *  - a COMPLETE preset application is explicit: `presetChanges` lists the
 *    real before/after values for the confirmation, and
 *    `completePresetPatch` applies every one of them — user agent and
 *    platform_version included — in a single patch: all of them or (on
 *    cancel) none. */

import type { ProfileForm } from "../model/types";
import type { FingerprintEntry } from "../../fingerprint/model/types";
import { pickedPlatformVersion } from "./phone.ts";
import { platformFieldsForOs } from "./platformFields.ts";
import { parseUserAgent } from "./uaConsistency.ts";
import { uaConfigAfterPreset } from "./uaOverride.ts";

export type PresetPicks = {
  hardware_concurrency?: number;
  device_memory?: number;
  platform_version?: string;
};

/// The GPU-only patch: preset identity + drawn hardware (cores, memory).
/// No user_agent, no ua_config, no platform_version — platform_version is
/// serialized into navigator data AND client hints, so a GPU pick must
/// never carry it; those absences are the rule this module exists to keep.
export function gpuOnlyPatch(
  f: ProfileForm,
  fp: FingerprintEntry,
  picks: PresetPicks,
): Partial<ProfileForm> {
  const nav = fp.payload?.navigator ?? {};
  return {
    gpu_preset_id: fp.id,
    hardware_concurrency: picks.hardware_concurrency ?? nav.hardware_concurrency ?? f.hardware_concurrency,
    device_memory: picks.device_memory ?? nav.device_memory ?? f.device_memory,
  };
}

/// The complete-preset patch: the GPU-only patch plus the donor's user
/// agent and platform version — and the override lifecycle step (Phase
/// 4.3c.6, Commit 4): the preset UA replaces the effective UA, so an
/// active manual override is cleared and its captured baseline removed,
/// in the same single patch. Applied only after the explicit
/// confirmation; cancel applies nothing.
export function completePresetPatch(
  f: ProfileForm,
  fp: FingerprintEntry,
  picks: PresetPicks,
): Partial<ProfileForm> {
  const nav = fp.payload?.navigator ?? {};
  const donorHints = fp.payload?.client_hints ?? {};
  const osFields = platformFieldsForOs(fp.platform);
  return {
    ...gpuOnlyPatch(f, fp, picks),
    // The template's own when the backend draws none, never the previous OS's (#131).
    platform_version: pickedPlatformVersion(picks.platform_version, fp.payload),
    user_agent: nav.user_agent ?? f.user_agent,
    ua_config: uaConfigAfterPreset(f.ua_config),
    // The donor's platform identity replaces any earlier catalog pick's
    // (Phase 5.4.3.2) — a complete replacement must not leave stale
    // catalog platform values behind. The payload's own values win;
    // the canonical per-OS mapping covers donors that declare only
    // their OS; an unidentifiable donor leaves the form values as-is.
    navigator_platform: nav.platform ?? osFields?.navigatorPlatform ?? f.navigator_platform,
    client_hints_platform: donorHints.platform ?? osFields?.clientHintsPlatform ?? f.client_hints_platform,
  };
}

export type PresetChange = { field: string; current: string; proposed: string };

function uaSummary(ua: string): string {
  const p = parseUserAgent(ua);
  if (!p.family) return "Unrecognized";
  const name = p.family === "chromium" ? "Chrome" : p.family === "gecko" ? "Firefox" : "Safari";
  return `${name} ${p.major ?? "?"} (${p.platform ?? "unknown OS"})`;
}

function screenSummary(w?: number, h?: number): string {
  return w && h ? `${w}×${h}` : "—";
}

/// The real before/after rows the confirmation shows. Every field the
/// complete preset touches is listed, changed or not — no hidden
/// modifications.
export function presetChanges(
  f: ProfileForm,
  current: FingerprintEntry | null,
  fp: FingerprintEntry,
  picks: PresetPicks,
): PresetChange[] {
  const patch = completePresetPatch(f, fp, picks);
  const donorScreen = fp.payload?.screen ?? {};
  const currentScreen = current?.payload?.screen ?? {};
  return [
    { field: "gpu", current: current?.label ?? "—", proposed: fp.label },
    { field: "platform", current: current?.platform ?? "—", proposed: fp.platform },
    { field: "userAgent", current: uaSummary(f.user_agent), proposed: uaSummary(patch.user_agent ?? f.user_agent) },
    {
      field: "platformVersion",
      current: f.platform_version || "—",
      proposed: patch.platform_version || "—",
    },
    {
      field: "navigatorPlatform",
      current: f.navigator_platform || "—",
      proposed: patch.navigator_platform || "—",
    },
    {
      field: "clientHintsPlatform",
      current: f.client_hints_platform || "—",
      proposed: patch.client_hints_platform || "—",
    },
    {
      field: "cores",
      current: String(f.hardware_concurrency),
      proposed: String(patch.hardware_concurrency ?? f.hardware_concurrency),
    },
    {
      field: "memory",
      current: `${f.device_memory} GB`,
      proposed: `${patch.device_memory ?? f.device_memory} GB`,
    },
    {
      field: "display",
      current: screenSummary(currentScreen.width, currentScreen.height),
      proposed: screenSummary(donorScreen.width, donorScreen.height),
    },
  ];
}
