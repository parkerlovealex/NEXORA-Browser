import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

/**
 * The What's New data contract (Phase 5.4.6.1). The dialog renders
 * patchlog.json unchecked, so these tests are the only thing standing
 * between a malformed or stale log and the operator: shape, ordering,
 * and — the drift guard — the latest release must be the version the
 * app itself declares, so a future release cannot silently ship with
 * outdated What's New content. The historical record (everything older
 * than the two newest releases) is pinned by hash: it is history, and
 * history does not get edited.
 */

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

type Block = { type?: string; text?: string; items?: string[] };
type Entry = { id?: string; title?: string; lead?: string; blocks?: Block[] };
type Release = { version?: string; date?: string; entries?: Entry[] };

const data = JSON.parse(readFileSync(join(HERE, "patchlog.json"), "utf8")) as {
  releases: Release[];
};
const releases = data.releases;

/** Numeric semver comparison: [2,1,10] > [2,1,9], unlike string order. */
function semver(version: string): [number, number, number] {
  const parts = version.split(".").map((p) => Number(p));
  assert.equal(parts.length, 3, `version "${version}" is not x.y.z`);
  assert.ok(parts.every((n) => Number.isInteger(n) && n >= 0), `version "${version}" is not numeric`);
  return parts as [number, number, number];
}
function cmpSemver(a: string, b: string): number {
  const x = semver(a);
  const y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

test("releases are ordered by descending numeric semantic version", () => {
  for (let i = 1; i < releases.length; i++) {
    assert.ok(
      cmpSemver(releases[i - 1].version!, releases[i].version!) > 0,
      `${releases[i - 1].version} must be newer than ${releases[i].version}`,
    );
  }
});

test("release versions are unique", () => {
  const seen = new Set(releases.map((r) => r.version));
  assert.equal(seen.size, releases.length);
});

test("every release has a valid date, and dates descend with the versions", () => {
  for (const r of releases) {
    assert.match(r.date ?? "", /^\d{4}-\d{2}-\d{2}$/, `${r.version} date format`);
    assert.ok(!Number.isNaN(Date.parse(r.date!)), `${r.version} date parses`);
    assert.ok((r.entries ?? []).length > 0, `${r.version} has entries`);
  }
  for (let i = 1; i < releases.length; i++) {
    assert.ok(
      releases[i - 1].date! >= releases[i].date!,
      `${releases[i - 1].version} (${releases[i - 1].date}) must not predate ${releases[i].version} (${releases[i].date})`,
    );
  }
});

test("every entry carries id, title, lead and blocks", () => {
  for (const r of releases) {
    for (const e of r.entries ?? []) {
      assert.ok(e.id && e.id.length > 0, `${r.version}: entry id`);
      assert.ok(e.title && e.title.length > 0, `${r.version}/${e.id}: title`);
      assert.ok(e.lead && e.lead.length > 0, `${r.version}/${e.id}: lead`);
      assert.ok(Array.isArray(e.blocks) && e.blocks.length > 0, `${r.version}/${e.id}: blocks`);
    }
  }
});

test("block types and their required content are valid", () => {
  for (const r of releases) {
    for (const e of r.entries ?? []) {
      for (const b of e.blocks ?? []) {
        if (b.type === "p" || b.type === "note" || b.type === "code") {
          assert.ok(b.text && b.text.length > 0, `${r.version}/${e.id}: ${b.type} block needs text`);
        } else if (b.type === "list") {
          assert.ok(
            Array.isArray(b.items) && b.items.length > 0 && b.items.every((i) => i.length > 0),
            `${r.version}/${e.id}: list block needs non-empty items`,
          );
        } else {
          assert.fail(`${r.version}/${e.id}: unknown block type "${b.type}"`);
        }
      }
    }
  }
});

test("DRIFT GUARD: the latest patchlog release is the app version", () => {
  const tauri = JSON.parse(readFileSync(join(ROOT, "src-tauri/tauri.conf.json"), "utf8")) as {
    version: string;
  };
  assert.equal(releases[0].version, tauri.version);
});

test("the historical record is unchanged", () => {
  const historical = releases.slice(2);
  assert.deepEqual(
    historical.map((r) => r.version),
    ["2.1.10", "2.1.9", "2.1.8", "2.1.7", "2.1.6", "2.1.5", "2.1.4", "2.1.3", "2.1.2", "2.1.1", "2.1.0", "2.0.3", "2.0.2", "2.0.1"],
  );
  // Canonical form: JSON with object keys sorted, compact separators —
  // the same construction used to pin this hash.
  const canonicalJson = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
    }
    return JSON.stringify(value);
  };
  const hash = createHash("sha256").update(canonicalJson(historical), "utf8").digest("hex");
  assert.equal(hash, "07fb46b8f12003160292cff566576e346187db85c39c18ceb216b2f9e425443a");
});
