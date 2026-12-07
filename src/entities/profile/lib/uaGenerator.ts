import type { CatalogRead } from "../../catalog/model/catalogRead.ts";
import {
  generateUnifiedUa,
  renderUnifiedSegmentVersion,
  resolveUnifiedMaterializationInputs,
  resolveUnifiedTemplate,
} from "../../catalog/model/unifiedEngine.ts";
import type { UaSelection } from "../model/types.ts";

/** Catalog UA generation core (Phase 5.4.2.1). Pure and deterministic: the
 *  CatalogRead facade over the active verified snapshot (v2.3.0 Stage 2A)
 *  and an existing UaSelection go in, a result comes out. Every catalog
 *  read below resolves through the facade, from the one snapshot it
 *  wraps. No DOM, no Tauri, no fetching, no profile
 *  mutation, and no invented data — a missing catalog entry, engine version,
 *  or device build is an explicit failure, never a guess.
 *
 *  Construction mirrors the website generator (web/app.js buildBrowserUa /
 *  buildVerifiedAppUa) byte-for-byte, with the directed exclusions: the
 *  website's hardcoded Opera engine map is not copied (the catalog record's
 *  engineVersion is authoritative), the iOS "15E148" build fallback is not
 *  copied, and a missing Android build fails instead of being silently
 *  omitted. The OS version is the selected device's latest (numerically
 *  sorted), matching the website's default; UaSelection carries no OS field.
 *
 *  Unified routing (v2.3.0 Stage 2B): when the active snapshot
 *  carries a verified unified dataset, desktop (Windows/macOS)
 *  browser generation is served by the unified generation engine
 *  from the dataset's verified templates — the authoritative
 *  generation source — and never falls back to the legacy desktop
 *  records of any snapshot. A genuinely legacy-only snapshot keeps
 *  the legacy construction below, unchanged. Android device
 *  generation (whose unified templates deliberately carry no
 *  device or build segments) and the iOS deferral are untouched.
 *
 *  Materialization (v2.3.0 Stage 2C): this generator is the one
 *  route every profile-generation path funnels through — the
 *  desktop and Android pickers, explicit UA regeneration, and the
 *  template path — so on a unified snapshot a desktop selection now
 *  resolves its engine version at generation time through the
 *  unified catalog's own recorded pairing for the resolved
 *  template (see resolveUnifiedMaterializationInputs): Edge,
 *  Opera and Yandex selections generate with the engine version
 *  the catalog pairs with the selected browser version, and a
 *  browser version with no recorded pairing fails closed. No
 *  profile field was added to carry an engine version; the
 *  resolution is re-derived from the active snapshot on every
 *  generation, exactly like the UA itself.
 *
 *  Android Layer-2 correction (v2.3.0 Stage 2D.4 amendment): on a
 *  unified snapshot the Android device path is governed by the
 *  unified contract — verified-only eligibility at generation time
 *  (the Android candidates resolve no verified template and are
 *  rejected) and the Chrome token rendered in tpl.android.chrome's
 *  declared format. Device model, OS version and build still come
 *  from the snapshot's device record; legacy-only snapshots are
 *  unchanged.
 *
 *  The runtime engine descriptor is an explicit input (Phase 5.4.2.3,
 *  catalog flows only): it comes from runtime::engine_version() via the
 *  caller's caps channel. It is never substituted with a compiled-in
 *  fallback here; a Chromium catalog claim that cannot be checked against a
 *  real descriptor fails.
 *
 *  Eligibility follows the catalog's own compatibility data:
 *    known Chromium + majors equal to the installed engine major → eligible
 *    known Chromium + different major → rejected (engine-major mismatch)
 *    Gecko / WebKit → generated, not-applicable (F1 governs live use)
 *    compatibility status "unknown" → generated, not-applicable, with the
 *      catalog's own reason (laboratory/export use only)
 *  iOS selections are rejected outright in this sub-step: iOS generation
 *  unlocks with the Phase 5.4.2.2 classifier correction.
 *
 *  Application templates carry the same engine rule (5.4.2.1 correction):
 *  "verified" attests the template's evidence, not its fit for every
 *  runtime. When the rendered UA carries a Chromium token, the descriptor
 *  is required and its major must equal the token's major — the same H2
 *  rule the profile-write boundary enforces — or the generation is
 *  rejected. The template's literal tokens are never rewritten to fit. */

export type UaGenerationResult =
  | { ok: true; ua: string; application: "eligible" | "not-applicable"; reason?: string }
  | { ok: false; error: string };

export interface UaGeneratorOptions {
  /** Full installed-engine version string from the runtime descriptor,
   *  or null/empty when the engine is unknown. */
  engineVersion?: string | null;
}

const fail = (error: string): UaGenerationResult => ({ ok: false, error });
const gen = (ua: string, application: "eligible" | "not-applicable", reason?: string): UaGenerationResult =>
  reason === undefined ? { ok: true, ua, application } : { ok: true, ua, application, reason };

function majorOf(version: string | null | undefined): number | null {
  if (!version) return null;
  const head = version.split(".")[0];
  return /^\d+$/.test(head) ? Number(head) : null;
}

/** Latest version by the website's numericVersionSort ordering (segments
 *  split on [._-], numeric compare, string compare on ties). */
function latestVersion(versions: string[]): string | null {
  if (versions.length === 0) return null;
  const sorted = [...new Set(versions)].sort((a, b) => {
    const aa = String(a).split(/[._-]/).map((x) => Number(x) || 0);
    const bb = String(b).split(/[._-]/).map((x) => Number(x) || 0);
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const diff = (aa[i] || 0) - (bb[i] || 0);
      if (diff) return diff;
    }
    return String(a).localeCompare(String(b));
  });
  return sorted[sorted.length - 1];
}

/** The device's exact build for an OS version: the builds map first, then
 *  the buildsRecent matching rule; null when the catalog records neither. */
function resolveBuild(device: any, osVersion: string): string | null {
  const direct = device?.builds?.[osVersion];
  if (typeof direct === "string" && direct !== "") return direct;
  const recent = Array.isArray(device?.buildsRecent)
    ? device.buildsRecent.find((x: any) => String(x?.version) === String(osVersion))
    : null;
  return typeof recent?.build === "string" && recent.build !== "" ? recent.build : null;
}

type CompatVerdict =
  | { application: "eligible"; reason?: undefined }
  | { application: "not-applicable"; reason: string }
  | { error: string };

/** Judge a generated UA against the catalog's compatibility object and the
 *  installed-engine descriptor. Shared by the desktop and Android paths. */
function judgeCompatibility(compat: any, engineVersion: string | null | undefined): CompatVerdict {
  if (!compat || typeof compat !== "object") {
    return { error: "the catalog records no engine compatibility for this selection" };
  }
  if (compat.status === "unknown") {
    return {
      application: "not-applicable",
      reason: typeof compat.reason === "string" && compat.reason !== "" ? compat.reason : "engine compatibility is unknown in the catalog",
    };
  }
  if (compat.family === "gecko" || compat.family === "webkit") {
    return {
      application: "not-applicable",
      reason: `${compat.family} user agents cannot back a Chromium live runtime (F1)`,
    };
  }
  if (compat.family === "chromium") {
    if (!Array.isArray(compat.majors) || compat.majors.length === 0) {
      return { error: "engine compatibility cannot be established: the catalog records no engine majors for this selection" };
    }
    const installed = majorOf(engineVersion ?? null);
    if (installed === null) {
      return { error: "engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied" };
    }
    if (!(compat.majors.length === 1 && compat.majors[0] === installed)) {
      return {
        error: `engine major mismatch: the catalog engine major for this selection is ${compat.majors.join("/")}, the installed engine is ${installed}`,
      };
    }
    return { application: "eligible" };
  }
  return { error: "the catalog records an unrecognised engine family for this selection" };
}

function checkRelease(read: CatalogRead, selection: UaSelection): string | null {
  if (selection.catalog_release_id !== read.releaseId) {
    return `stale selection: it names catalog release ${selection.catalog_release_id ?? "(none)"}, the bundled catalog is ${read.releaseId}`;
  }
  return null;
}

/** Desktop generation from the unified dataset (v2.3.0 Stage 2B;
 *  materialization resolution added in Stage 2C).
 *  When the active snapshot carries a verified unified dataset it
 *  is the authoritative generation source for desktop selections:
 *  the (platform, browser) pair resolves to its one verified
 *  unified template — an excluded combination or a pair with no
 *  verified template fails closed — the selection's versions are
 *  resolved through the template's declared bindings (an engine
 *  version comes only from the catalog's recorded pairing for
 *  that template; a browser version without one fails closed),
 *  and the unified engine assembles the UA from the template's
 *  token sequence. Applicability is judged from the unified
 *  record's own engine family, with the same H2 rule the
 *  application-template path enforces: a Chromium token in the
 *  rendered UA must match the installed engine major. */
function generateDesktopUaUnified(
  read: CatalogRead,
  platform: string,
  browserId: string,
  browserVersion: string,
  opts: UaGeneratorOptions,
): UaGenerationResult {
  const resolved = resolveUnifiedTemplate(read, platform, browserId);
  if (!resolved.ok) return fail(resolved.error);
  const template = resolved.template;
  const inputs = resolveUnifiedMaterializationInputs(read, template, browserVersion);
  if (!inputs.ok) return fail(inputs.error);
  const generated = generateUnifiedUa(read, template.id, inputs.inputs);
  if (!generated.ok) return fail(generated.error);
  const family = template.engine_family;
  if (family === "gecko" || family === "webkit") {
    return gen(generated.ua, "not-applicable", `${family} user agents cannot back a Chromium live runtime (F1)`);
  }
  if (family === "blink") {
    const chromiumToken = /(?:Chrome|Chromium|CriOS)\/(\d+)/.exec(generated.ua);
    if (chromiumToken) {
      const installed = majorOf(opts.engineVersion ?? null);
      if (installed === null) {
        return fail("engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied");
      }
      if (Number(chromiumToken[1]) !== installed) {
        return fail(
          `engine major mismatch: the template's Chromium major is ${chromiumToken[1]}, the installed engine is ${installed}`,
        );
      }
    }
    return gen(generated.ua, "eligible");
  }
  return fail(`the unified catalog records an unrecognised engine family "${family}" for template "${template.id}"`);
}

export function generateBrowserUa(
  read: CatalogRead,
  selection: UaSelection,
  opts: UaGeneratorOptions = {},
): UaGenerationResult {
  const releaseError = checkRelease(read, selection);
  if (releaseError) return fail(releaseError);
  if (selection.template_id) {
    return fail("this selection names an application template; use generateVerifiedAppUa");
  }
  const platform = selection.platform ?? "";
  const browserId = selection.browser_id ?? "";
  const browserVersion = selection.browser_version ?? "";
  if (!browserId || !browserVersion) return fail("the selection does not name a browser and version");

  if (platform === "ios") {
    return fail("iOS generation is deferred to Phase 5.4.2.2 (classifier correction)");
  }

  if (platform === "windows" || platform === "macos") {
    if (read.hasUnifiedDataset()) {
      return generateDesktopUaUnified(read, platform, browserId, browserVersion, opts);
    }
    const platformData = read.desktopPlatform(platform);
    const browser = platformData?.browsers?.[browserId];
    if (!browser) return fail(`the catalog has no ${browserId} browser for ${platform}`);
    const record = Array.isArray(browser.versions)
      ? browser.versions.find((v: any) => v.uaVersion === browserVersion)
      : null;
    if (!record) return fail(`the catalog has no ${browserId} version ${browserVersion} for ${platform}`);
    if (browserId === "safari" && platform !== "macos") return fail("Safari is only available for macOS");
    const chromiumPlatform =
      platform === "windows" ? "Windows NT 10.0; Win64; x64" : "Macintosh; Intel Mac OS X 10_15_7";
    let ua: string;
    if (browserId === "firefox") {
      const firefoxPlatform = platform === "windows" ? "Windows NT 10.0; Win64; x64" : "Macintosh; Intel Mac OS X 10.15";
      ua = `Mozilla/5.0 (${firefoxPlatform}; rv:${browserVersion}) Gecko/20100101 Firefox/${browserVersion}`;
    } else if (browserId === "safari") {
      ua = `Mozilla/5.0 (${chromiumPlatform}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${browserVersion} Safari/605.1.15`;
    } else {
      if (!record.engineVersion) {
        return fail(`the catalog record for ${browserId} ${browserVersion} carries no engine version`);
      }
      const base = `Mozilla/5.0 (${chromiumPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${record.engineVersion} Safari/537.36`;
      if (browserId === "chrome") ua = base;
      else if (browserId === "edge") ua = `${base} Edg/${browserVersion}`;
      else if (browserId === "opera") ua = `${base} OPR/${browserVersion}`;
      else return fail(`unsupported ${platform} browser: ${browserId}`);
    }
    const verdict = judgeCompatibility(record.engineCompatibility, opts.engineVersion);
    if ("error" in verdict) return fail(verdict.error);
    return gen(ua, verdict.application, verdict.reason);
  }

  if (platform === "android") {
    // Unified contract (v2.3.0 Stage 2D.4 corrective amendment —
    // the golden-vector gate's ruling that the unified contract
    // governs the Android Layer-2 divergences): when the active
    // snapshot carries a verified unified dataset, the (android,
    // browser) pair must first resolve to a verified unified
    // template. The Android candidates (Edge, Opera, Yandex) are
    // recorded only as candidate examples, so they resolve none
    // and are rejected here — the legacy EdgA/OPR forms are never
    // produced on a unified snapshot. The device record below
    // still supplies the model, OS version and recorded build,
    // and the Chrome token is rendered in the format the resolved
    // template's declared binding records (tpl.android.chrome:
    // reduced-major), never verbatim. A genuinely legacy-only
    // snapshot keeps the legacy construction exactly as before.
    let androidTemplate: any = null;
    if (read.hasUnifiedDataset()) {
      const resolved = resolveUnifiedTemplate(read, "android", browserId);
      if (!resolved.ok) return fail(resolved.error);
      androidTemplate = resolved.template;
    }
    const device = read.androidDevice(selection.device_id);
    if (!device) return fail(`the catalog has no Android device "${selection.device_id ?? "(none)"}"`);
    const osVersion = Array.isArray(device.osVersions) ? latestVersion(device.osVersions.map(String)) : null;
    if (!osVersion) return fail(`device ${device.id} has no supported OS versions in the catalog`);
    const build = resolveBuild(device, osVersion);
    if (!build) {
      return fail(`the catalog records no build for ${device.id} on Android ${osVersion}; a build is never fabricated or omitted`);
    }
    const model = device.uaModel || device.id;
    const listKey = (
      { chrome: "chromeAndroid", firefox: "firefoxAndroid", edge: "edgeAndroid", opera: "operaAndroid" } as Record<string, string>
    )[browserId];
    if (!listKey) return fail(`"${browserId}" is not a catalog browser for Android`);
    const versions = read.browserVersionList(listKey);
    if (!Array.isArray(versions) || !versions.includes(browserVersion)) {
      return fail(`the catalog has no ${browserId} version ${browserVersion} for Android`);
    }
    const compat = read.browserVersionCompatibility(listKey, browserVersion);
    if (!compat) return fail(`the catalog records no compatibility entry for ${browserId} ${browserVersion} on Android`);
    const head = `Mozilla/5.0 (Linux; Android ${osVersion}; ${model} Build/${build}) AppleWebKit/537.36 (KHTML, like Gecko) `;
    let ua: string;
    if (browserId === "chrome") {
      let chromeVersion = browserVersion;
      if (androidTemplate !== null) {
        const rendered = renderUnifiedSegmentVersion(read, androidTemplate, "Chrome", browserVersion);
        if (rendered === null) {
          return fail(
            `the Chrome version "${browserVersion}" cannot be rendered in the format template "${androidTemplate.id}" declares for its Chrome token`,
          );
        }
        chromeVersion = rendered;
      }
      ua = `${head}Chrome/${chromeVersion} Mobile Safari/537.36`;
    } else if (browserId === "firefox") {
      ua = `Mozilla/5.0 (Android ${osVersion}; Mobile; rv:${browserVersion}) Gecko/${browserVersion} Firefox/${browserVersion}`;
    } else {
      if (androidTemplate !== null) {
        return fail(
          `the unified catalog verifies template "${androidTemplate.id}" for android + ${browserId}, but no device-driven generation form is defined for it`,
        );
      }
      const engineVersion = opts.engineVersion ?? "";
      if (!engineVersion) {
        return fail("engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied");
      }
      const base = `${head}Chrome/${engineVersion} Mobile Safari/537.36`;
      ua = browserId === "edge" ? `${base} EdgA/${browserVersion}` : `${base} OPR/${browserVersion}`;
    }
    const verdict = judgeCompatibility(compat, opts.engineVersion);
    if ("error" in verdict) return fail(verdict.error);
    return gen(ua, verdict.application, verdict.reason);
  }

  return fail(`unsupported platform: ${platform || "(none)"}`);
}

/** Generate from a VERIFIED application template record, resolved by its
 *  exact template_id. Candidate records are always rejected. Slot values
 *  resolve through the record's own slots map (dotted paths into the
 *  devices catalog, e.g. "meta.apps.facebook.version" — the website reads
 *  the app's top-level version/build pair the same way); a slot that cannot
 *  be resolved fails the generation. Literal template content — including
 *  its Android and Chrome tokens — is never altered. */
export function generateVerifiedAppUa(
  read: CatalogRead,
  selection: UaSelection,
  opts: UaGeneratorOptions = {},
): UaGenerationResult {
  const releaseError = checkRelease(read, selection);
  if (releaseError) return fail(releaseError);
  if (!selection.template_id) return fail("this selection does not name an application template");
  if (selection.browser_id != null || selection.browser_version != null) {
    return fail("a mixed selection: an application template selection must not name a browser or browser version");
  }
  const record = read.uaTemplateRecord(selection.template_id);
  if (!record) return fail(`the catalog has no template "${selection.template_id}"`);
  if (record.status !== "verified") {
    return fail(`template "${record.id}" is not verified (status: ${record.status}); candidate templates are never generated`);
  }
  if (record.platform !== selection.platform) {
    return fail(`template "${record.id}" is a ${record.platform} template; the selection claims ${selection.platform ?? "(no platform)"}`);
  }
  if (typeof record.template !== "string" || record.template === "") {
    return fail(`template "${record.id}" carries no template string`);
  }
  if (Array.isArray(record.unresolved_slots) && record.unresolved_slots.length > 0) {
    return fail(`template "${record.id}" has unresolved slots: ${record.unresolved_slots.join(", ")}`);
  }
  let ua = record.template as string;
  const placeholders = [...ua.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
  for (const name of new Set(placeholders)) {
    const path = record.slots?.[name];
    if (typeof path !== "string" || path === "") {
      return fail(`template "${record.id}" slot {${name}} has no catalog source`);
    }
    const value: unknown = read.deviceSlotValue(path);
    if (typeof value !== "string" || value === "") {
      return fail(`template "${record.id}" slot {${name}} cannot be resolved from the catalog (${path})`);
    }
    ua = ua.split(`{${name}}`).join(value);
  }
  // Engine eligibility, the H2 rule: a Chromium token in the rendered UA
  // must match the installed engine major, checked against the explicit
  // descriptor. The literal token is never rewritten to make it match.
  const chromiumToken = /(?:Chrome|Chromium|CriOS)\/(\d+)/.exec(ua);
  if (chromiumToken) {
    const installed = majorOf(opts.engineVersion ?? null);
    if (installed === null) {
      return fail("engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied");
    }
    if (Number(chromiumToken[1]) !== installed) {
      return fail(
        `engine major mismatch: the template's Chromium major is ${chromiumToken[1]}, the installed engine is ${installed}`,
      );
    }
  }
  return gen(ua, "eligible");
}
