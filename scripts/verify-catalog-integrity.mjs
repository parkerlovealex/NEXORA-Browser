#!/usr/bin/env node
/**
 * Catalog packaging integrity guard (Phase 5.4.8.6 correction).
 *
 * Verifies that the four bundled catalog files in a directory have
 * exactly the sizes and SHA-256 hashes pinned in
 * src/entities/catalog/model/catalogSnapshot.ts. Run it against the
 * source files before packaging and against dist/catalog/ after the
 * frontend build:
 *
 *   node scripts/verify-catalog-integrity.mjs public/catalog
 *   node scripts/verify-catalog-integrity.mjs dist/catalog
 *
 * Exits 1 on the first sign of trouble (missing file, size mismatch,
 * hash mismatch, or pins that cannot be read). The pins are parsed
 * from catalogSnapshot.ts so that file stays the single source of
 * truth; this guard never carries its own copy of the values.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const snapshotPath = join(
  repoRoot,
  "src/entities/catalog/model/catalogSnapshot.ts",
);

function fail(message) {
  console.error(`catalog integrity: ${message}`);
  process.exit(1);
}

const dirArg = process.argv[2];
if (!dirArg) {
  fail("usage: verify-catalog-integrity.mjs <catalog-directory>");
}
const catalogDir = resolve(process.cwd(), dirArg);

const snapshotSource = readFileSync(snapshotPath, "utf8");

/** Extract the entries of a `key: { ... }` record literal from the
 *  snapshot source. The snapshot file's shape is fixed and guarded by
 *  the TypeScript checks; a parse failure here fails the build loudly
 *  rather than letting an unverified catalog through. */
function parseRecord(source, constName) {
  const start = source.indexOf(`export const ${constName}`);
  if (start === -1) fail(`could not find ${constName} in catalogSnapshot.ts`);
  const body = source.slice(start, source.indexOf("};", start));
  const entries = {};
  const entryPattern = /(\w+):\s*\{([^}]*)\}/g;
  let match;
  while ((match = entryPattern.exec(body)) !== null) {
    entries[match[1]] = match[2];
  }
  if (Object.keys(entries).length === 0) {
    fail(`could not parse any entries of ${constName} in catalogSnapshot.ts`);
  }
  return entries;
}

/** Extract the entries of a `key: "value"` record literal (used for
 *  CATALOG_FILE_PATHS, whose values are plain strings). */
function parseStringRecord(source, constName) {
  const start = source.indexOf(`export const ${constName}`);
  if (start === -1) fail(`could not find ${constName} in catalogSnapshot.ts`);
  const body = source.slice(start, source.indexOf("};", start));
  const entries = {};
  const entryPattern = /(\w+):\s*"([^"]+)"/g;
  let match;
  while ((match = entryPattern.exec(body)) !== null) {
    entries[match[1]] = match[2];
  }
  if (Object.keys(entries).length === 0) {
    fail(`could not parse any entries of ${constName} in catalogSnapshot.ts`);
  }
  return entries;
}

const pinEntries = parseRecord(snapshotSource, "PINNED_CATALOG_FILES");
const pathEntries = parseStringRecord(snapshotSource, "CATALOG_FILE_PATHS");

const keys = ["manifest", "desktop", "devices", "uaTemplates"];
let failures = 0;
for (const key of keys) {
  const pinBody = pinEntries[key];
  const filePathValue = pathEntries[key];
  if (!pinBody || !filePathValue) fail(`snapshot is missing the "${key}" entry`);
  const sizeMatch = /sizeBytes:\s*(\d+)/.exec(pinBody);
  const hashMatch = /sha256:\s*"([0-9a-f]{64})"/.exec(pinBody);
  if (!sizeMatch || !hashMatch) {
    fail(`snapshot entry "${key}" could not be parsed`);
  }
  const expectedSize = Number(sizeMatch[1]);
  const expectedHash = hashMatch[1];
  const fileName = filePathValue.split("/").pop();
  const filePath = join(catalogDir, fileName);

  let bytes;
  try {
    statSync(filePath);
    bytes = readFileSync(filePath);
  } catch {
    console.error(`catalog integrity: MISSING ${fileName} in ${catalogDir}`);
    failures += 1;
    continue;
  }
  const actualHash = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== expectedSize) {
    console.error(
      `catalog integrity: SIZE MISMATCH ${fileName}: ${bytes.length} bytes, pinned ${expectedSize}`,
    );
    failures += 1;
    continue;
  }
  if (actualHash !== expectedHash) {
    console.error(
      `catalog integrity: HASH MISMATCH ${fileName}: sha256 ${actualHash}, pinned ${expectedHash}`,
    );
    failures += 1;
    continue;
  }
  console.log(`catalog integrity: OK ${fileName} (${bytes.length} bytes)`);
}

if (failures > 0) {
  fail(`${failures} catalog file(s) in ${catalogDir} do not match the pins`);
}
console.log(`catalog integrity: all four files in ${catalogDir} match the pins`);
