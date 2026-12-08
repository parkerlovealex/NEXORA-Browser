import { create } from "zustand";
import {
  catalogRead,
  type CatalogRead,
  type CatalogTemplateClassificationEntry,
} from "../../../entities/catalog/model/catalogRead.ts";
import { useCatalogStore } from "../../../entities/catalog/model/catalogStore.ts";
import {
  generateUnifiedUa,
  templateNeedsEngineVersion,
} from "../../../entities/catalog/model/unifiedEngine.ts";
import {
  androidDeviceBuild,
  androidVersionListKey,
  constructAndroidDeviceUa,
  latestAndroidOsVersion,
} from "../../../entities/catalog/model/androidDeviceUa.ts";
import { clip } from "../../../shared/lib/clipboard.ts";
import { toast } from "../../../shared/model/toast.ts";
import { t } from "../../../shared/i18n";

/** User-Agent Studio model (v2.3.0 Stage 3B). The session-only
 *  state and generation logic of the user-agent section; the
 *  interface itself is Stage 3C. Everything generated here goes
 *  through the existing unified engine (generateUnifiedUa) over
 *  the existing CatalogRead facade — there is no second engine,
 *  no legacy fallback, and no profile involvement: this module
 *  imports nothing from entities/profile and writes nothing
 *  anywhere but its own in-memory store (ruling Q5: session
 *  only; a restart clears selections and results).
 *
 *  Version policy (ruling Q1): selecting an entry prefills the
 *  version fields with the entry's recorded fixture set. The
 *  browser and engine versions are then independently editable —
 *  generation calls the engine DIRECTLY with the values as
 *  entered, never through the profile pairing resolver, and an
 *  engine version is never derived from the browser version.
 *  A result produced from values that differ from the recorded
 *  set is flagged customVersions: mechanically generated, not a
 *  reproduced catalog fixture. The OS version token is an
 *  explicit input of the same kind (an empty field means the
 *  entry's recorded token, the engine's own default).
 *
 *  Android has two flows over the same entries (Stage 3A §4.4):
 *  template-direct generation of tpl.android.chrome /
 *  tpl.android.firefox through the engine (Layer 1, generate),
 *  and the device-driven construction (Layer 2, generateDevice)
 *  through the shared pure construction extracted under ruling
 *  G2 — device, latest recorded OS version and recorded build
 *  from the snapshot's device record (ruling Q2), with NO
 *  installed-engine judgement: the Studio reports the catalog's
 *  output, the profile adapter keeps its own verdict for
 *  profiles. The Studio offers the device flow only on a unified
 *  snapshot; on a legacy-only snapshot it is unavailable, like
 *  everything else here.
 *
 *  Candidates and deferred entries are inventory, never
 *  selections: their classification is exposed faithfully
 *  (candidates carry the UNVERIFIED CANDIDATE marking in the
 *  interface, ruling Q4) and selectTemplate refuses them, as the
 *  engine itself refuses to generate them. */

/* ------------------------- inventory helpers ------------------------- */

/** The platform records of the unified dataset (labels are the
 *  records' own display names), or an empty list when the
 *  snapshot carries no unified dataset. */
export function studioPlatforms(read: CatalogRead): any[] {
  return read.operatingSystems() ?? [];
}

/** Every known entry with its recorded classification — verified,
 *  candidate and deferred alike — in dataset order. */
export function studioEntries(read: CatalogRead): CatalogTemplateClassificationEntry[] {
  return read.templateClassifications() ?? [];
}

/** The one verified entry recorded for an (os, browser) pair, or
 *  null when the pair has none (a candidate-only pair, an
 *  excluded combination, an unknown pair). */
export function studioVerifiedEntryForPair(
  read: CatalogRead,
  osId: string,
  browserId: string,
): CatalogTemplateClassificationEntry | null {
  return (
    studioEntries(read).find(
      (e) => e.classification === "verified" && e.osId === osId && e.browserId === browserId,
    ) ?? null
  );
}

export interface UaStudioTemplateInputs {
  /** Whether assembling this entry requires an engine-version
   *  input — the engine's own fact (ruling G1), never re-derived. */
  needsEngineVersion: boolean;
  /** The recorded fixture pair: the catalog's verified version
   *  set for this entry. Either value is null when the fixture
   *  records none. */
  fixtureBrowserVersion: string | null;
  fixtureEngineVersion: string | null;
  /** The entry's recorded UA OS version token, or null. */
  recordedOsVersionToken: string | null;
}

const isObj = (v: any): boolean => !!v && typeof v === "object" && !Array.isArray(v);
const strOrNull = (v: any): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The input facts of one unified entry: what its generation
 *  needs and what the catalog records for it. Null when the id
 *  names no unified template record (candidates live in their
 *  own section of the dataset and are read through
 *  studioEntries / the facade's candidate accessors). */
export function studioTemplateInputs(
  read: CatalogRead,
  templateId: string,
): UaStudioTemplateInputs | null {
  const template = read.unifiedTemplate(templateId);
  if (template === null) return null;
  const fixture = isObj(template.fixture) ? template.fixture : null;
  return {
    needsEngineVersion: templateNeedsEngineVersion(read, template),
    fixtureBrowserVersion: strOrNull(fixture?.browser_version),
    fixtureEngineVersion: strOrNull(fixture?.engine_version),
    recordedOsVersionToken: strOrNull(template.ua_os_version_token),
  };
}

/** The Android device inventory of the active snapshot. */
export function studioAndroidDevices(read: CatalogRead): any[] {
  return read.androidDevices();
}

export interface UaStudioDeviceFacts {
  device: any;
  /** The device's latest recorded OS version — the version the
   *  device flow uses, shown read-only (ruling Q2). */
  osVersion: string | null;
  /** The recorded build for that OS version, or null when the
   *  catalog records none (generation then fails closed). */
  build: string | null;
}

/** The recorded facts of one device for the device flow. Null
 *  when the catalog has no such device. */
export function studioDeviceFacts(read: CatalogRead, deviceId: string): UaStudioDeviceFacts | null {
  const device = read.androidDevice(deviceId);
  if (device === null) return null;
  const osVersion = latestAndroidOsVersion(device);
  return {
    device,
    osVersion,
    build: osVersion === null ? null : androidDeviceBuild(device, osVersion),
  };
}

/** The recorded browser-version list for an Android browser (the
 *  device flow's version choices), or an empty list when the
 *  catalog records none for it. */
export function studioDeviceBrowserVersions(read: CatalogRead, browserId: string): string[] {
  const listKey = androidVersionListKey(browserId);
  if (listKey === null) return [];
  const list = read.browserVersionList(listKey);
  return Array.isArray(list) ? list.map(String) : [];
}

/* ------------------------------ results ------------------------------ */

export interface UaStudioResult {
  id: number;
  ua: string;
  /** The unified entry the result was generated from (for the
   *  device flow, the Android entry whose browser was built). */
  templateId: string;
  /** The release the result was generated from — recorded per
   *  result, so a list can never silently mix releases. */
  releaseId: string;
  flow: "template" | "android-device";
  /** Template flow only: the effective version inputs differ
   *  from the entry's recorded fixture set, so this string was
   *  mechanically generated from user-supplied versions — not a
   *  reproduced catalog fixture (ruling Q1). Always false for
   *  the device flow, whose every value is a catalog record. */
  customVersions: boolean;
}

/** Clipboard inputs, injectable for tests (the catalog store's
 *  dependency-injection pattern). Production passes nothing: the
 *  app's existing clipboard API. */
export interface UaStudioCopyDeps {
  write?: (text: string) => Promise<void>;
}

/* ------------------------------- store ------------------------------- */

export interface UaStudioState {
  /* selection */
  platform: string | null;
  /** A VERIFIED entry id — candidates and deferred entries are
   *  never selectable (selectTemplate refuses them). */
  templateId: string | null;
  browserVersion: string;
  engineVersion: string;
  osVersionToken: string;
  /* Android device flow */
  deviceId: string | null;
  deviceBrowserVersion: string;
  /** The last generation attempt's failure, verbatim from the
   *  engine or the construction; null after a success and after
   *  any input change. */
  lastError: string | null;
  /** Every successful generation, newest first, duplicates
   *  retained (ruling Q6). Cleared only by clearResults. */
  results: UaStudioResult[];

  selectPlatform: (platform: string | null) => void;
  selectTemplate: (templateId: string, read?: CatalogRead) => void;
  setBrowserVersion: (value: string) => void;
  setEngineVersion: (value: string) => void;
  setOsVersionToken: (value: string) => void;
  selectDevice: (deviceId: string | null) => void;
  setDeviceBrowserVersion: (value: string) => void;
  generate: (read?: CatalogRead) => void;
  generateDevice: (read?: CatalogRead) => void;
  clearResults: () => void;
  copyResult: (id: number, deps?: UaStudioCopyDeps) => Promise<boolean>;
  copyAll: (deps?: UaStudioCopyDeps) => Promise<boolean>;
}

/** The facade a generation runs against: the caller's, when one
 *  is passed (the page's useCatalogRead, a test's real-snapshot
 *  facade), else the one over the catalog store's session
 *  snapshot, built at call time. The facade is never stored —
 *  the session snapshot cannot change mid-session, and each
 *  result records the release it came from. */
function resolveRead(read?: CatalogRead): CatalogRead | null {
  if (read !== undefined) return read;
  const snapshot = useCatalogStore.getState().snapshot;
  return snapshot === null ? null : catalogRead(snapshot);
}

const NO_UNIFIED_DATASET =
  "the active catalog carries no unified dataset; unified generation is unavailable";

let nextResultId = 1;

export const useUaStudio = create<UaStudioState>()((set, get) => {
  /** Copy through the existing clipboard API only; a failure is
   *  the existing copy-failure toast and a false return, never a
   *  claimed success (the CopyField pattern). */
  const copyText = async (text: string, deps?: UaStudioCopyDeps): Promise<boolean> => {
    const write = deps?.write ?? ((value: string) => clip.write(value));
    try {
      await write(text);
      return true;
    } catch (e) {
      toast.fail({ title: t("copyField.failed"), detail: e });
      return false;
    }
  };

  return {
    platform: null,
    templateId: null,
    browserVersion: "",
    engineVersion: "",
    osVersionToken: "",
    deviceId: null,
    deviceBrowserVersion: "",
    lastError: null,
    results: [],

    selectPlatform: (platform) =>
      set({ platform, templateId: null, browserVersion: "", engineVersion: "", osVersionToken: "", lastError: null }),

    selectTemplate: (templateId, read) => {
      const facade = resolveRead(read);
      if (facade === null) return;
      // Only verified entries are selectable. A candidate, a
      // deferred entry or an unknown id changes nothing — the
      // interface shows those rows disabled, and the model keeps
      // the same guarantee.
      if (facade.templateClassification(templateId) !== "verified") return;
      const template = facade.unifiedTemplate(templateId);
      if (template === null) return;
      const inputs = studioTemplateInputs(facade, templateId);
      set({
        templateId,
        platform: typeof template.os_id === "string" ? template.os_id : get().platform,
        browserVersion: inputs?.fixtureBrowserVersion ?? "",
        engineVersion: inputs?.fixtureEngineVersion ?? "",
        osVersionToken: inputs?.recordedOsVersionToken ?? "",
        lastError: null,
      });
    },

    setBrowserVersion: (value) => set({ browserVersion: value, lastError: null }),
    setEngineVersion: (value) => set({ engineVersion: value, lastError: null }),
    setOsVersionToken: (value) => set({ osVersionToken: value, lastError: null }),
    selectDevice: (deviceId) => set({ deviceId, lastError: null }),
    setDeviceBrowserVersion: (value) => set({ deviceBrowserVersion: value, lastError: null }),

    generate: (read) => {
      const facade = resolveRead(read);
      if (facade === null || !facade.hasUnifiedDataset()) {
        set({ lastError: NO_UNIFIED_DATASET });
        return;
      }
      const s = get();
      if (s.templateId === null) {
        set({ lastError: "no catalog entry is selected" });
        return;
      }
      const generated = generateUnifiedUa(facade, s.templateId, {
        browserVersion: s.browserVersion === "" ? undefined : s.browserVersion,
        engineVersion: s.engineVersion === "" ? undefined : s.engineVersion,
        osVersionToken: s.osVersionToken === "" ? undefined : s.osVersionToken,
      });
      if (!generated.ok) {
        set({ lastError: generated.error });
        return;
      }
      const inputs = studioTemplateInputs(facade, s.templateId);
      const effectiveToken = s.osVersionToken === "" ? (inputs?.recordedOsVersionToken ?? null) : s.osVersionToken;
      const customVersions =
        s.browserVersion !== (inputs?.fixtureBrowserVersion ?? "") ||
        s.engineVersion !== (inputs?.fixtureEngineVersion ?? "") ||
        effectiveToken !== (inputs?.recordedOsVersionToken ?? null);
      set({
        lastError: null,
        results: [
          {
            id: nextResultId++,
            ua: generated.ua,
            templateId: s.templateId,
            releaseId: facade.releaseId,
            flow: "template" as const,
            customVersions,
          },
          ...s.results,
        ],
      });
    },

    generateDevice: (read) => {
      const facade = resolveRead(read);
      if (facade === null || !facade.hasUnifiedDataset()) {
        set({ lastError: NO_UNIFIED_DATASET });
        return;
      }
      const s = get();
      if (s.templateId === null) {
        set({ lastError: "no catalog entry is selected" });
        return;
      }
      const template = facade.unifiedTemplate(s.templateId);
      if (template === null || template.os_id !== "android" || typeof template.browser_id !== "string") {
        set({
          lastError: `the selected entry "${s.templateId}" is not an Android entry; the device flow needs an Android entry`,
        });
        return;
      }
      const built = constructAndroidDeviceUa(facade, {
        deviceId: s.deviceId,
        browserId: template.browser_id,
        browserVersion: s.deviceBrowserVersion,
      });
      if (!built.ok) {
        set({ lastError: built.error });
        return;
      }
      set({
        lastError: null,
        results: [
          {
            id: nextResultId++,
            ua: built.ua,
            templateId: s.templateId,
            releaseId: facade.releaseId,
            flow: "android-device" as const,
            customVersions: false,
          },
          ...s.results,
        ],
      });
    },

    clearResults: () => set({ results: [] }),

    copyResult: async (id, deps) => {
      const result = get().results.find((r) => r.id === id);
      if (result === undefined) return false;
      return copyText(result.ua, deps);
    },

    copyAll: async (deps) => {
      const results = get().results;
      if (results.length === 0) return false;
      return copyText(results.map((r) => r.ua).join("\n"), deps);
    },
  };
});
