/// One-time rename of this window's storage keys from the upstream
/// "shardx-" names to "nexora-" (Decision 3B, Item 7), run at startup
/// before anything reads them. A value is copied exactly, the copy is
/// read back before the old key goes, and a key already under its new
/// name is never overwritten — so an existing user's folders hand-over,
/// What's New seen-version and theme survive the rename, and running it
/// again changes nothing. Blocked or broken storage stops nothing: the
/// app starts, and the next start tries again. Only types are used, so
/// `npm run test:unit` runs it as it is.

/** The part of `localStorage` the migration uses. */
export type MigrationStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** [old, new]: the value moves, exactly as it was. */
const RENAMES: ReadonlyArray<readonly [string, string]> = [
  ["shardx-folders", "nexora-folders"],
  ["shardx-patchlog-seen-version", "nexora-patchlog-seen-version"],
  ["shardx-ui-kit-theme", "nexora-ui-kit-theme"],
];

/** Gone with the star prompt (Item 6): removed, never migrated. */
const REMOVALS: readonly string[] = ["shardx-star-prompt"];

/** This window's storage, or null where it is blocked. */
function windowStore(): MigrationStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Moves every legacy value to its new key. `store` is injectable for
 * tests; the app calls it with no argument. Never throws.
 */
export function migrateStorageKeys(store?: MigrationStore | null): void {
  const s = store === undefined ? windowStore() : store;
  if (!s) return;
  for (const [from, to] of RENAMES) {
    try {
      if (s.getItem(to) !== null) {
        // The new key is authoritative: never overwrite it. Dropping the
        // old key is cleanup; if that fails it is retried next start.
        try {
          s.removeItem(from);
        } catch { /* cleanup failed: the new value stands */ }
        continue;
      }
      const value = s.getItem(from);
      if (value === null) continue;
      s.setItem(to, value);
      // The old key goes only once the copy is confirmed in place; a
      // failed copy (the set above threw, or the read-back differs)
      // leaves the old value where it was.
      if (s.getItem(to) === value) {
        try {
          s.removeItem(from);
        } catch { /* cleanup failed: the new value stands */ }
      }
    } catch { /* blocked or broken storage: leave this key as it was */ }
  }
  for (const key of REMOVALS) {
    try {
      s.removeItem(key);
    } catch { /* blocked: retried next start */ }
  }
}
