import assert from "node:assert/strict";
import { test } from "node:test";
import { quitClosure } from "./quitItems.ts";

test("quit with nothing open asks nothing", () => {
  assert.deepEqual(quitClosure([], []), { localOnly: [], kind: "none" });
});

test("quit names locally running profiles (Stage 6F C2)", () => {
  const one = quitClosure([], [{ id: "a", name: "A" }]);
  assert.equal(one.kind, "localOne");
  assert.deepEqual(one.localOnly.map((p) => p.id), ["a"]);
  const many = quitClosure([], [{ id: "a", name: "A" }, { id: "b", name: "B" }]);
  assert.equal(many.kind, "localMany");
  assert.deepEqual(many.localOnly.map((p) => p.id), ["a", "b"]);
});

test("a team profile running here is named once, by its session", () => {
  const mixed = quitClosure(
    [{ profile_id: "t1", name: "Team one" }],
    [{ id: "t1", name: "Team one" }, { id: "a", name: "A" }],
  );
  assert.equal(mixed.kind, "mixed");
  assert.deepEqual(mixed.localOnly.map((p) => p.id), ["a"]);
  const teamOnly = quitClosure(
    [{ profile_id: "t1", name: "Team one" }],
    [{ id: "t1", name: "Team one" }],
  );
  assert.equal(teamOnly.kind, "teamOne");
  assert.deepEqual(teamOnly.localOnly, []);
});
