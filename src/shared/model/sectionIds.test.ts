import { test } from "node:test";
import assert from "node:assert/strict";
import { LEGACY_SECTIONS, migrateSeenPages, resolveSectionId } from "./sectionIds.ts";

/** The section rename's migration contract: a retired id resolves
 *  to its successor everywhere it can be stored (the URL, the
 *  onboarding record), a current id always wins, and migrating
 *  twice changes nothing the second time. */

test("the legacy section value resolves to the new section", () => {
    assert.equal(resolveSectionId("proxyshard"), "nodemaven");
    assert.deepEqual(LEGACY_SECTIONS, { proxyshard: "nodemaven" });
});

test("current values pass through and unknown values resolve to nothing", () => {
    assert.equal(resolveSectionId("nodemaven"), "nodemaven");
    assert.equal(resolveSectionId("profiles"), "profiles");
    assert.equal(resolveSectionId("no-such-page"), null);
    assert.equal(resolveSectionId(""), null);
    assert.equal(resolveSectionId(null), null);
    assert.equal(resolveSectionId(undefined), null);
});

test("pagesSeen migrates the legacy id in place", () => {
    assert.deepEqual(migrateSeenPages(["profiles", "proxyshard", "settings"]), ["profiles", "nodemaven", "settings"]);
});

test("when both the old and the new value are stored, the new value wins once", () => {
    assert.deepEqual(migrateSeenPages(["proxyshard", "nodemaven"]), ["nodemaven"]);
    assert.deepEqual(migrateSeenPages(["nodemaven", "proxyshard"]), ["nodemaven"]);
});

test("unknown ids drop out and duplicates collapse", () => {
    assert.deepEqual(migrateSeenPages(["profiles", "gone", "profiles"]), ["profiles"]);
    assert.deepEqual(migrateSeenPages([]), []);
});

test("migration is idempotent", () => {
    const once = migrateSeenPages(["proxyshard", "profiles", "proxyshard"]);
    assert.deepEqual(migrateSeenPages(once), once);
});
