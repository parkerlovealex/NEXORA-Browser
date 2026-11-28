import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeProfileMeta } from "./profileMeta.ts";

const BUILT = { id: "p1", rev: 2, proxy_id: null, last_launched_at: null, gpu_preset_id: "g2", extensions: [] };

test("unknown _meta keys survive an edit that keeps the template", () => {
  const prev = { id: "p1", rev: 1, created_at: "2026-01-01", pinned: true, future_key: { x: 1 }, last_launched_at: "2026-06-01" };
  const out = mergeProfileMeta(prev, BUILT);
  assert.equal(out.created_at, "2026-01-01");
  assert.equal(out.pinned, true);
  assert.deepEqual(out.future_key, { x: 1 });
  assert.equal(out.rev, 2);
  assert.equal(out.last_launched_at, null);
});

test("4.3c.1a: unknown _meta keys survive a template change too", () => {
  // _meta belongs to the profile, not the template: the merge takes the
  // stored meta regardless of which payload base the edit started from.
  const prev = { created_at: "2026-01-01", team_note: "keep me" };
  const out = mergeProfileMeta(prev, BUILT);
  assert.equal(out.created_at, "2026-01-01");
  assert.equal(out.team_note, "keep me");
});

test("conditional flags clear when the built meta omits them", () => {
  const prev = { real_gpu: true, color: "#fff", android_media: true, screen_custom: true, created_at: "x" };
  const out = mergeProfileMeta(prev, BUILT);
  for (const flag of ["real_gpu", "color", "android_media", "screen_custom"]) {
    assert.equal(flag in out, false, flag);
  }
  assert.equal(out.created_at, "x");
  const withFlags = mergeProfileMeta(prev, { ...BUILT, real_gpu: true, color: "#000" });
  assert.equal(withFlags.real_gpu, true);
  assert.equal(withFlags.color, "#000");
});

test("no previous meta: the built meta stands alone", () => {
  assert.deepEqual(mergeProfileMeta(undefined, BUILT), BUILT);
  assert.deepEqual(mergeProfileMeta(null, BUILT), BUILT);
});
