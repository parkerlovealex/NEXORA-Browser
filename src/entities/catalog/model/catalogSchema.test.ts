import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifestSchema } from "./catalogSchema.ts";

/** Phase 5.4.8.3 schema-reconciliation suite (GPT ruling): the
 *  manifest schema now recognizes the signed-release metadata
 *  (releaseType / breakingChanges) under exactly the semantic rules
 *  the 5.4.8.1 verifier enforces, while the historical bundled
 *  manifest — neither field, pinned bytes — validates unchanged.
 *  Every case starts from the real bundled manifest. */

const bundled = JSON.parse(
  readFileSync(new URL("../../../../public/catalog/catalog-manifest.json", import.meta.url), "utf8"),
);

const signedBase = (): any => ({
  ...structuredClone(bundled),
  catalogReleaseId: "2026.12.15.1",
  releaseSequence: 4,
  signing: {
    status: "signed",
    algorithm: "ed25519",
    keyId: "nexora-catalog-1",
    signature: null,
    note: "Signed release.",
  },
});

test("the existing bundled manifest passes unchanged", () => {
  assert.equal(validateManifestSchema(structuredClone(bundled)), null);
});

test("a valid signed ordinary manifest passes (with or without an empty breakingChanges)", () => {
  const plain = signedBase();
  plain.releaseType = "ordinary";
  assert.equal(validateManifestSchema(plain), null);
  const withEmpty = signedBase();
  withEmpty.releaseType = "ordinary";
  withEmpty.breakingChanges = { removedDevices: [], removedBrowserVersions: [], removedTemplates: [] };
  assert.equal(validateManifestSchema(withEmpty), null);
});

test("a valid signed removal-bearing manifest passes", () => {
  const m = signedBase();
  m.releaseType = "removal-bearing";
  m.releaseSequence = 100;
  m.breakingChanges = {
    removedDevices: ["galaxy-a52"],
    removedBrowserVersions: [],
    removedTemplates: ["messenger-android-candidate-1"],
  };
  assert.equal(validateManifestSchema(m), null);
});

test("an ordinary manifest with actual removals fails", () => {
  const m = signedBase();
  m.releaseType = "ordinary";
  m.breakingChanges = { removedDevices: ["galaxy-a52"], removedBrowserVersions: [], removedTemplates: [] };
  assert.match(validateManifestSchema(m) ?? "", /must not list removals/);
  // Removals with no declared type fail too: removal privileges
  // require an explicit removal-bearing classification.
  const undeclared = signedBase();
  undeclared.breakingChanges = { removedDevices: ["galaxy-a52"] };
  assert.match(validateManifestSchema(undeclared) ?? "", /must not list removals/);
});

test("a removal-bearing manifest with missing arrays fails", () => {
  const noSection = signedBase();
  noSection.releaseType = "removal-bearing";
  assert.match(validateManifestSchema(noSection) ?? "", /must carry breakingChanges/);
  const partial = signedBase();
  partial.releaseType = "removal-bearing";
  partial.breakingChanges = { removedDevices: ["galaxy-a52"] };
  assert.match(validateManifestSchema(partial) ?? "", /removedBrowserVersions/);
});

test("a removal-bearing manifest with all-empty arrays fails", () => {
  const m = signedBase();
  m.releaseType = "removal-bearing";
  m.breakingChanges = { removedDevices: [], removedBrowserVersions: [], removedTemplates: [] };
  assert.match(validateManifestSchema(m) ?? "", /at least one removal/);
});

test("an invalid release type fails", () => {
  const m = signedBase();
  m.releaseType = "major";
  assert.match(validateManifestSchema(m) ?? "", /releaseType must be/);
});

test("an unknown top-level field still fails", () => {
  const m = signedBase();
  m.releaseType = "ordinary";
  m.surprise = true;
  assert.match(validateManifestSchema(m) ?? "", /unexpected top-level field/);
});

test("an unknown breaking-change field fails", () => {
  const m = signedBase();
  m.releaseType = "removal-bearing";
  m.breakingChanges = {
    removedDevices: ["galaxy-a52"],
    removedBrowserVersions: [],
    removedTemplates: [],
    removedProfiles: ["x"],
  };
  assert.match(validateManifestSchema(m) ?? "", /unexpected field/);
});

test("malformed removal arrays fail", () => {
  const notArray = signedBase();
  notArray.releaseType = "removal-bearing";
  notArray.breakingChanges = { removedDevices: "galaxy-a52", removedBrowserVersions: [], removedTemplates: [] };
  assert.match(validateManifestSchema(notArray) ?? "", /array of strings/);
  const nonString = signedBase();
  nonString.releaseType = "ordinary";
  nonString.breakingChanges = { removedDevices: [42], removedBrowserVersions: [], removedTemplates: [] };
  assert.match(validateManifestSchema(nonString) ?? "", /array of strings/);
});
