import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { loadCatalogSnapshot, type CatalogFiles } from "./catalogLoader.ts";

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
    readFileSync(new URL("./catalogSnapshot.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from\s+["'][^"']*profile/);
  assert.doesNotMatch(src, /uaConfig/);
});
