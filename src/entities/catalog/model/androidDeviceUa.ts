import type { CatalogRead } from "./catalogRead.ts";
import {
  renderUnifiedSegmentVersion,
  resolveUnifiedTemplate,
} from "./unifiedEngine.ts";

/** Android device-driven UA construction (Layer 2), extracted in
 *  v2.3.0 Stage 3B under ruling G2 from the profile adapter
 *  (entities/profile/lib/uaGenerator.ts), where this construction
 *  lived welded to profile semantics. The construction is pure
 *  catalog work: it reads only through the one CatalogRead facade
 *  it is given, resolves the (android, browser) pair against the
 *  unified catalog when the snapshot carries one, takes the device
 *  model, OS version and recorded build from the snapshot's device
 *  record, and renders the browser token in the format the
 *  verified template's declared binding records. It judges
 *  NOTHING about the installed runtime: applicability against the
 *  installed engine remains the profile adapter's own verdict,
 *  applied by the adapter on top of this construction (the
 *  catalog compatibility record the construction resolved is
 *  returned for exactly that purpose). The User-Agent Studio
 *  consumes the construction alone — its output is the catalog's
 *  answer for the recorded inputs, identical to the website's
 *  for equivalent inputs.
 *
 *  Behaviour is the adapter's, unchanged: on a unified snapshot
 *  the Android candidates (Edge, Opera, Yandex) resolve no
 *  verified template and are rejected before any device data is
 *  read, so the legacy EdgA/OPR forms are never produced there;
 *  those forms survive only on genuinely legacy-only snapshots,
 *  where their Chrome token is the caller-supplied engine version
 *  (the adapter's installed-engine descriptor). A missing device,
 *  OS version, build, version-list entry or compatibility record
 *  is an explicit failure — a build is never fabricated or
 *  omitted, and no value is borrowed from another record. */

export interface AndroidDeviceUaInput {
  /** The catalog device id (the device record supplies the model,
   *  the OS version and the build). */
  deviceId: string | null | undefined;
  browserId: string;
  browserVersion: string;
  /** The caller-supplied engine version. Read ONLY by the
   *  legacy-only Edge/Opera construction, whose Chrome token it
   *  supplies verbatim (the profile adapter passes its installed
   *  engine descriptor). On a unified snapshot it is never read:
   *  the Android candidates are rejected before construction. */
  engineVersion?: string | null;
}

export type AndroidDeviceUaResult =
  | {
      ok: true;
      ua: string;
      /** The catalog compatibility record resolved for this
       *  (browser, version) pair — returned so a caller that
       *  judges applicability (the profile adapter) judges the
       *  same record the construction resolved. The construction
       *  itself renders no verdict from it. */
      compat: any;
    }
  | { ok: false; error: string };

const fail = (error: string): AndroidDeviceUaResult => ({ ok: false, error });

/** The devices-artifact version-list key for an Android browser
 *  id, or null when the catalog records no Android version list
 *  for it. The one mapping both the construction and its
 *  consumers (the Studio's version choices) read. */
export function androidVersionListKey(browserId: string): string | null {
  return (
    ({ chrome: "chromeAndroid", firefox: "firefoxAndroid", edge: "edgeAndroid", opera: "operaAndroid" }) as Record<string, string>
  )[browserId] ?? null;
}

/** Latest version by the website's numericVersionSort ordering
 *  (segments split on [._-], numeric compare, string compare on
 *  ties). */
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

/** The device's latest recorded OS version — the OS version the
 *  device-driven construction always uses (the recorded rule:
 *  there is no OS selection). Null when the catalog records none. */
export function latestAndroidOsVersion(device: any): string | null {
  return Array.isArray(device?.osVersions)
    ? latestVersion(device.osVersions.map(String))
    : null;
}

/** The device's exact build for an OS version: the builds map
 *  first, then the buildsRecent matching rule; null when the
 *  catalog records neither. */
export function androidDeviceBuild(device: any, osVersion: string): string | null {
  const direct = device?.builds?.[osVersion];
  if (typeof direct === "string" && direct !== "") return direct;
  const recent = Array.isArray(device?.buildsRecent)
    ? device.buildsRecent.find((x: any) => String(x?.version) === String(osVersion))
    : null;
  return typeof recent?.build === "string" && recent.build !== "" ? recent.build : null;
}

/** Construct the device-driven Android UA for one recorded
 *  (device, browser, version) triple. Pure; mutates nothing. */
export function constructAndroidDeviceUa(
  read: CatalogRead,
  input: AndroidDeviceUaInput,
): AndroidDeviceUaResult {
  const browserId = input.browserId;
  const browserVersion = input.browserVersion;
  // Unified contract (v2.3.0 Stage 2D.4 corrective amendment):
  // when the active snapshot carries a verified unified dataset,
  // the (android, browser) pair must first resolve to a verified
  // unified template. The Android candidates (Edge, Opera,
  // Yandex) are recorded only as candidate examples, so they
  // resolve none and are rejected here — the legacy EdgA/OPR
  // forms are never produced on a unified snapshot. The device
  // record below still supplies the model, OS version and
  // recorded build, and the Chrome token is rendered in the
  // format the resolved template's declared binding records
  // (tpl.android.chrome: reduced-major), never verbatim. A
  // genuinely legacy-only snapshot keeps the legacy construction
  // exactly as before.
  let androidTemplate: any = null;
  if (read.hasUnifiedDataset()) {
    const resolved = resolveUnifiedTemplate(read, "android", browserId);
    if (!resolved.ok) return fail(resolved.error);
    androidTemplate = resolved.template;
  }
  const device = read.androidDevice(input.deviceId);
  if (!device) return fail(`the catalog has no Android device "${input.deviceId ?? "(none)"}"`);
  const osVersion = latestAndroidOsVersion(device);
  if (!osVersion) return fail(`device ${device.id} has no supported OS versions in the catalog`);
  const build = androidDeviceBuild(device, osVersion);
  if (!build) {
    return fail(`the catalog records no build for ${device.id} on Android ${osVersion}; a build is never fabricated or omitted`);
  }
  const model = device.uaModel || device.id;
  const listKey = androidVersionListKey(browserId);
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
    const engineVersion = input.engineVersion ?? "";
    if (!engineVersion) {
      return fail("engine unknown: the installed engine descriptor is unavailable, so this catalog selection cannot be applied");
    }
    const base = `${head}Chrome/${engineVersion} Mobile Safari/537.36`;
    ua = browserId === "edge" ? `${base} EdgA/${browserVersion}` : `${base} OPR/${browserVersion}`;
  }
  return { ok: true, ua, compat };
}
