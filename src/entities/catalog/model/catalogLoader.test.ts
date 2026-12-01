import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadCatalogSnapshot, type CatalogFiles } from "./catalogLoader.ts";
import { CATALOG_RELEASE_ID, PINNED_CATALOG_FILES } from "./catalogSnapshot.ts";
import { validateDesktopSchema, validateDevicesSchema } from "./catalogSchema.ts";

/** Phase 5.4.1 regression suite. The happy path loads the REAL bundled
 *  snapshot from public/catalog/; failure cases mutate copies in memory.
 *  `remanifest` recomputes the manifest's size/hash entries for a mutated
 *  artifact, simulating a coherent-but-wrong snapshot so the deeper
 *  consistency checks — not the corruption checks — are what fire. */

const readBundled = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../../../../public/catalog/${name}`, import.meta.url)));

function realFiles(): CatalogFiles {
  return {
    manifest: readBundled("catalog-manifest.json"),
    desktop: readBundled("desktop-catalog.json"),
    devices: readBundled("devices.json"),
    uaTemplates: readBundled("ua_templates.json"),
  };
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const encode = (v: any): Uint8Array => new TextEncoder().encode(JSON.stringify(v));
const decode = (bytes: Uint8Array): any => JSON.parse(new TextDecoder().decode(bytes));

function remanifest(files: CatalogFiles, key: "desktop" | "devices" | "uaTemplates"): CatalogFiles {
  const manifest = decode(files.manifest);
  manifest.artifacts[key].sha256 = sha256(files[key]);
  manifest.artifacts[key].sizeBytes = files[key].length;
  return { ...files, manifest: encode(manifest) };
}

test("valid bundled catalog loads", async () => {
  const res = await loadCatalogSnapshot(realFiles());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.snapshot.releaseId, "2026.11.28.3");
  assert.equal(res.snapshot.releaseSequence, 3);
  assert.equal(res.snapshot.signingStatus, "unsigned");
  assert.deepEqual(res.snapshot.counts, {
    androidDevices: 44,
    iosDevices: 15,
    templates: 12,
    verifiedTemplates: 1,
    candidateTemplates: 11,
  });
  assert.equal(res.snapshot.artifacts.devices.dataVersion, "2026.11.28.1");
  assert.equal(res.snapshot.artifacts.desktop.dataVersion, "2026.11.28.2");
  assert.equal(res.snapshot.artifacts.uaTemplates.dataVersion, "2026.11.28.2");
});

test("offline launch: loads from in-memory bytes, no network involved", async () => {
  // The pure loader takes bytes only; nothing here can reach the network.
  const res = await loadCatalogSnapshot(realFiles());
  assert.equal(res.ok, true);
});

test("missing artifact: the whole snapshot is rejected", async () => {
  const files = realFiles();
  const res = await loadCatalogSnapshot({ ...files, devices: new Uint8Array(0) });
  assert.equal(res.ok, false);
  const res2 = await loadCatalogSnapshot({ manifest: files.manifest });
  assert.equal(res2.ok, false);
});

test("invalid JSON is rejected", async () => {
  const files = realFiles();
  const broken = new TextEncoder().encode("{ not json");
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: broken }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /not valid JSON/);
});

test("incorrect hash is rejected", async () => {
  const files = realFiles();
  const tampered = new Uint8Array(files.devices);
  tampered[tampered.length - 2] ^= 0xff;
  const res = await loadCatalogSnapshot({ ...files, devices: tampered });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /hash does not match/);
});

test("incorrect file size is rejected", async () => {
  const files = realFiles();
  const res = await loadCatalogSnapshot({ ...files, devices: files.devices.slice(0, -1) });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /size does not match/);
});

test("release inconsistency is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  devices.meta.catalogReleaseId = "1999.01.01.9";
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /different catalog release/);
});

test("a coherent snapshot of another release is rejected by the build pins", async () => {
  const files = realFiles();
  const manifest = decode(files.manifest);
  manifest.catalogReleaseId = "9999.12.31.9";
  const devices = decode(files.devices);
  devices.meta.catalogReleaseId = "9999.12.31.9";
  const desktop = decode(files.desktop);
  desktop.catalogReleaseId = "9999.12.31.9";
  const uaTemplates = decode(files.uaTemplates);
  uaTemplates.catalogReleaseId = "9999.12.31.9";
  let next: CatalogFiles = {
    manifest: encode(manifest),
    desktop: encode(desktop),
    devices: encode(devices),
    uaTemplates: encode(uaTemplates),
  };
  next = remanifest(remanifest(remanifest(next, "desktop"), "devices"), "uaTemplates");
  const res = await loadCatalogSnapshot(next);
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /expected "2026\.11\.28\.3"/);
});

test("duplicate record IDs are rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  devices.android.push({ ...devices.android[0] });
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /duplicate device id/);
});

test("candidate templates remain candidate", async () => {
  const res = await loadCatalogSnapshot(realFiles());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.snapshot.counts.candidateTemplates, 11);
  const instagram = res.snapshot.uaTemplates.records.find((r: any) => r.app === "instagram");
  assert.equal(instagram.status, "candidate");
});

test("the verified template remains verified", async () => {
  const res = await loadCatalogSnapshot(realFiles());
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.snapshot.counts.verifiedTemplates, 1);
  const verified = res.snapshot.uaTemplates.records.filter((r: any) => r.status === "verified");
  assert.equal(verified.length, 1);
  assert.equal(verified[0].id, "facebook-android-fb4a-observed-2026-v1");
  assert.equal(typeof verified[0].template, "string");
});

test("profile system untouched: the loader has no storage or Tauri surface", () => {
  const src =
    readFileSync(new URL("./catalogLoader.ts", import.meta.url), "utf8") +
    readFileSync(new URL("./catalogSnapshot.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /localStorage|invoke\(|@tauri-apps/);
});

test("existing ua_config untouched: the loader never imports the profile model", () => {
  const src =
    readFileSync(new URL("./catalogLoader.ts", import.meta.url), "utf8") +
    readFileSync(new URL("./catalogSnapshot.ts", import.meta.url), "utf8") +
    readFileSync(new URL("./catalogSchema.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from\s+["'][^"']*profile/);
  assert.doesNotMatch(src, /uaConfig/);
});

/* ---- Phase 5.4.1 correction: full canonical schema validation. --------
 * Every mutation below is re-manifested (or, for the manifest itself,
 * reaches schema validation before the build pins), so the schema check —
 * not an integrity check — is what must reject the snapshot. */

test("schema: manifest signing status outside the enum is rejected", async () => {
  const files = realFiles();
  const manifest = decode(files.manifest);
  manifest.signing.status = "pending";
  const res = await loadCatalogSnapshot({ ...files, manifest: encode(manifest) });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: manifest with an unexpected top-level field is rejected", async () => {
  const files = realFiles();
  const manifest = decode(files.manifest);
  manifest.extra = true;
  const res = await loadCatalogSnapshot({ ...files, manifest: encode(manifest) });
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a device with a non-positive display width is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  devices.android[0].display.w = 0;
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a device missing a required field is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  delete devices.android[1].soc;
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: an iOS device missing a build for one of its OS versions is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  const ios = devices.ios_emulation[0];
  delete ios.builds[ios.osVersions[0]];
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: duplicate values inside a device's ramGb are rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  devices.android[2].ramGb = [8, 8];
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a verified template record without a template is rejected", async () => {
  const files = realFiles();
  const ua = decode(files.uaTemplates);
  ua.records.find((r: any) => r.status === "verified").template = null;
  const res = await loadCatalogSnapshot(remanifest({ ...files, uaTemplates: encode(ua) }, "uaTemplates"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a candidate template record carrying a template is rejected", async () => {
  const files = realFiles();
  const ua = decode(files.uaTemplates);
  ua.records.find((r: any) => r.status === "candidate").template = "Mozilla/5.0";
  const res = await loadCatalogSnapshot(remanifest({ ...files, uaTemplates: encode(ua) }, "uaTemplates"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a template record without evidence is rejected", async () => {
  const files = realFiles();
  const ua = decode(files.uaTemplates);
  delete ua.records[0].evidence;
  const res = await loadCatalogSnapshot(remanifest({ ...files, uaTemplates: encode(ua) }, "uaTemplates"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a template record with an unexpected field is rejected", async () => {
  const files = realFiles();
  const ua = decode(files.uaTemplates);
  ua.records[0].surprise = 1;
  const res = await loadCatalogSnapshot(remanifest({ ...files, uaTemplates: encode(ua) }, "uaTemplates"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: an unrecognised coverage state is rejected", async () => {
  const files = realFiles();
  const ua = decode(files.uaTemplates);
  ua.coverage[0].platforms.android = "unknown";
  const res = await loadCatalogSnapshot(remanifest({ ...files, uaTemplates: encode(ua) }, "uaTemplates"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a desktop browser version without an engine version is rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  delete desktop.platforms.windows.browsers.chrome.versions[0].engineVersion;
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("schema: a duplicate OS version id inside a desktop platform is rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.macos.osVersions.push({ ...desktop.platforms.macos.osVersions[0] });
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

/* ---- Phase 5.4.1 correction 2: canonical engine-compatibility rules. -- */

test("compat: an unknown compatibility state with a reason is valid", () => {
  const desktop = decode(realFiles().desktop);
  desktop.platforms.windows.browsers.chrome.versions[0].engineCompatibility = {
    status: "unknown",
    reason: "No published engine mapping for this entry.",
  };
  assert.equal(validateDesktopSchema(desktop), null);
});

test("compat: majors may be null where the canonical validator permits it", () => {
  const desktop = decode(realFiles().desktop);
  desktop.platforms.macos.browsers.safari.versions[0].engineCompatibility = {
    family: "webkit",
    majors: null,
    basis: "platform-engine-webkit",
  };
  assert.equal(validateDesktopSchema(desktop), null);
});

test("compat: an unknown sidecar entry with a reason is valid", () => {
  const devices = decode(realFiles().devices);
  const key = Object.keys(devices.meta.browserVersions)[0];
  const version = devices.meta.browserVersions[key][0];
  devices.meta.browserVersionCompatibility[key][version] = {
    status: "unknown",
    reason: "Engine mapping not yet collected.",
  };
  assert.equal(validateDevicesSchema(devices), null);
});

test("compat: an unrecognised compatibility basis is rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.windows.browsers.chrome.versions[0].engineCompatibility.basis = "guessed";
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: a desktop browser with the wrong engine family is rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.windows.browsers.firefox.versions[0].engineCompatibility.family = "chromium";
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: chromium majors that differ from the engineVersion major are rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.windows.browsers.chrome.versions[0].engineCompatibility.majors = [999];
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: browser-is-engine majors that differ from the uaVersion major are rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.macos.browsers.safari.versions[0].engineCompatibility.majors = [999];
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: an unknown compatibility state without a reason is rejected", async () => {
  const files = realFiles();
  const desktop = decode(files.desktop);
  desktop.platforms.windows.browsers.edge.versions[0].engineCompatibility = { status: "unknown" };
  const res = await loadCatalogSnapshot(remanifest({ ...files, desktop: encode(desktop) }, "desktop"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: a missing devices compatibility sidecar is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  delete devices.meta.browserVersionCompatibility;
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("compat: a sidecar that misses one listed version is rejected", async () => {
  const files = realFiles();
  const devices = decode(files.devices);
  const key = Object.keys(devices.meta.browserVersions)[0];
  delete devices.meta.browserVersionCompatibility[key][devices.meta.browserVersions[key][0]];
  const res = await loadCatalogSnapshot(remanifest({ ...files, devices: encode(devices) }, "devices"));
  assert.equal(res.ok, false);
  if (!res.ok) assert.match(res.error, /fails schema validation/);
});

test("pins parity: the Rust write-boundary pins match the TypeScript pins (5.4.2.4)", () => {
  const rust = readFileSync(
    new URL("../../../../crates/ua-validation/src/catalog.rs", import.meta.url),
    "utf8",
  );
  assert.ok(rust.includes(`"${CATALOG_RELEASE_ID}"`), "release id pin");
  for (const [key, pin] of Object.entries(PINNED_CATALOG_FILES)) {
    assert.ok(rust.includes(pin.sha256), `${key} sha256 pin`);
    assert.ok(rust.includes(`, ${pin.sizeBytes})`), `${key} size pin`);
  }
});
