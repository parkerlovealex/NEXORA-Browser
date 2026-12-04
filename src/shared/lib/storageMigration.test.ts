import { test } from "node:test";
import assert from "node:assert/strict";
import { migrateStorageKeys, type MigrationStore } from "./storageMigration.ts";

/**
 * The Decision 3B Item 7 migration matrix: an existing user's values
 * move to the nexora- keys exactly, the new key always wins, failures
 * lose nothing, and a second run changes nothing.
 */

type Fake = MigrationStore & { data: Map<string, string> };

function fake(initial: Record<string, string> = {}, faults: { set?: boolean; remove?: boolean; get?: boolean } = {}): Fake {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      if (faults.get) throw new Error("blocked");
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key, value) {
      if (faults.set) throw new Error("quota");
      data.set(key, value);
    },
    removeItem(key) {
      if (faults.remove) throw new Error("blocked");
      data.delete(key);
    },
  };
}

const entries = (s: Fake) => Object.fromEntries([...s.data.entries()].sort());

/** Realistic existing-user values, one per migrated key. */
const EXISTING: Record<string, string> = {
  "shardx-folders": "[\"Work\",\"Clients\"]",
  "shardx-patchlog-seen-version": "2.1.10",
  "shardx-ui-kit-theme": "dark",
};
const MIGRATED: Record<string, string> = {
  "nexora-folders": "[\"Work\",\"Clients\"]",
  "nexora-patchlog-seen-version": "2.1.10",
  "nexora-ui-kit-theme": "dark",
};

test("old keys only: every value migrates exactly, old keys removed", () => {
  const s = fake({ ...EXISTING });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), MIGRATED);
});

test("new keys only: values preserved, nothing changes", () => {
  const s = fake({ ...MIGRATED });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), MIGRATED);
});

test("both keys: the new value wins and is never overwritten", () => {
  const s = fake({ "shardx-ui-kit-theme": "dark", "nexora-ui-kit-theme": "light" });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), { "nexora-ui-kit-theme": "light" });
});

test("neither key: no value is created", () => {
  const s = fake();
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), {});
});

test("empty-string value: preserved exactly, not treated as missing", () => {
  const s = fake({ "shardx-patchlog-seen-version": "" });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), { "nexora-patchlog-seen-version": "" });
});

test("copy failure: the old value is retained, nothing is lost", () => {
  const s = fake({ ...EXISTING }, { set: true });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), EXISTING);
});

test("cleanup failure: the new value stands and a later run finishes the job", () => {
  const s = fake({ ...EXISTING }, { remove: true });
  migrateStorageKeys(s);
  // Both copies exist; the new ones are authoritative.
  assert.equal(s.data.get("nexora-ui-kit-theme"), "dark");
  assert.equal(s.data.get("nexora-folders"), "[\"Work\",\"Clients\"]");
  assert.equal(s.data.get("nexora-patchlog-seen-version"), "2.1.10");
  // Once removal works again, the retry cleans up without touching values.
  const healed = fake(Object.fromEntries(s.data));
  migrateStorageKeys(healed);
  assert.deepEqual(entries(healed), MIGRATED);
});

test("repeated startup: the second run changes nothing", () => {
  const s = fake({ ...EXISTING });
  migrateStorageKeys(s);
  const once = entries(s);
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), once);
});

test("storage unavailable: no throw, with a blocked store or none at all", () => {
  const s = fake({ ...EXISTING }, { get: true, set: true, remove: true });
  migrateStorageKeys(s);
  migrateStorageKeys(null);
});

test("star-prompt legacy key: removed, never migrated", () => {
  const s = fake({ "shardx-star-prompt": "done", ...EXISTING });
  migrateStorageKeys(s);
  assert.deepEqual(entries(s), MIGRATED);
});
