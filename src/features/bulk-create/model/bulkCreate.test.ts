import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { BulkCreateContext, BulkCreateInput } from "./bulkCreate.ts";

// The model's graph uses the app's extensionless and directory import
// specifiers (shared/constants, shared/i18n), which Vite resolves but
// `node --test` cannot, and shared/i18n imports its locale JSON
// without the import attribute node ESM requires. Same test-file
// plumbing as uaStudio.test.ts; no app file changes.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/.test(specifier)) {
        for (const cand of [`${specifier}.ts`, `${specifier}/index.ts`, `${specifier}.tsx`, `${specifier}/index.tsx`]) {
          try {
            return nextResolve(cand, context);
          } catch { /* try the next shape */ }
        }
      }
      throw e;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const {
  BULK_MAX, bulkProblems, firstBulkProblem, parseQuantity, planNames, prefixStemOf,
} = await import("./bulkCreate.ts");

/** Bulk create validation (Stage 4A). The rules mirror the single
 *  profile form's, rule for rule; these tests pin the boundaries the
 *  stage names: the quantity cap, the prefix, the name plan's
 *  collision rule, and each shared setting's membership rule. */

const input = (over: Partial<BulkCreateInput> = {}): BulkCreateInput => ({
  quantity: "3", prefix: "Acc", folder: "", os: "Windows", templateId: null,
  color: "", tagIds: [], newTags: [], proxyId: null, newProxyLine: "", extensions: [], notes: "",
  ...over,
});

const ctx = (over: Partial<BulkCreateContext> = {}): BulkCreateContext => ({
  existingNames: [], templateIds: ["tpl-1"], proxyIds: ["px-1"], extensionIds: ["ext-1"], tagIds: ["tag-1"],
  ...over,
});

test("quantity: the text must be a whole number", () => {
  assert.equal(parseQuantity("1"), 1);
  assert.equal(parseQuantity("100"), 100);
  assert.equal(parseQuantity(" 7 "), 7);
  assert.equal(parseQuantity("2.5"), null);
  assert.equal(parseQuantity("ten"), null);
  assert.equal(parseQuantity(""), null);
  assert.equal(parseQuantity("1e3"), null);
  assert.equal(bulkProblems(input({ quantity: "2.5" }), ctx()).quantity, "Enter a whole number");
  assert.equal(bulkProblems(input({ quantity: "" }), ctx()).quantity, "Enter a whole number");
});

test("quantity: from 1 to the cap of 100, the cap in the message", () => {
  assert.equal(BULK_MAX, 100);
  assert.equal(bulkProblems(input({ quantity: "0" }), ctx()).quantity, "Enter a number from 1 to 100");
  assert.equal(bulkProblems(input({ quantity: "-3" }), ctx()).quantity, "Enter a number from 1 to 100");
  assert.equal(bulkProblems(input({ quantity: "101" }), ctx()).quantity, "Enter a number from 1 to 100");
  assert.equal(bulkProblems(input({ quantity: "1" }), ctx()).quantity, undefined);
  assert.equal(bulkProblems(input({ quantity: "100" }), ctx()).quantity, undefined);
});

test("prefix: required, as the form's name is required", () => {
  assert.equal(bulkProblems(input({ prefix: "" }), ctx()).prefix, "Enter a name prefix");
  assert.equal(bulkProblems(input({ prefix: "   " }), ctx()).prefix, "Enter a name prefix");
  assert.equal(bulkProblems(input({ prefix: "Acc" }), ctx()).prefix, undefined);
});

test("names: the prefix and the lowest numbers nobody uses yet", () => {
  assert.deepEqual(planNames("Acc", 3, []), ["Acc 1", "Acc 2", "Acc 3"]);
  assert.deepEqual(planNames("  Acc ", 2, []), ["Acc 1", "Acc 2"]);
  // The single form's nextName rule, over a batch: taken numbers are skipped.
  assert.deepEqual(planNames("Profile", 3, ["Profile 1", "Profile 2"]), ["Profile 3", "Profile 4", "Profile 5"]);
  assert.deepEqual(planNames("Profile", 3, ["Profile 1", "Profile 2", "Profile 4"]), ["Profile 3", "Profile 5", "Profile 6"]);
});

test("names: no planned name collides, with existing profiles or in the batch", () => {
  const existing = ["Acc 1", "Acc 2", "Acc 3", "Acc 5", "Acc 8", "Other 1"];
  const planned = planNames("Acc", 6, existing);
  assert.equal(planned.length, 6);
  assert.equal(new Set(planned).size, planned.length);
  for (const name of planned) assert.ok(!existing.includes(name), name);
  // A full run at the cap, against a crowded list, still plans clean.
  const crowded = Array.from({ length: 250 }, (_, i) => `Profile ${i + 1}`);
  const full = planNames("Profile", BULK_MAX, crowded);
  assert.equal(full.length, BULK_MAX);
  assert.equal(new Set(full).size, BULK_MAX);
  for (const name of full) assert.ok(!crowded.includes(name), name);
});

test("names: an unusable prefix or quantity plans nothing", () => {
  assert.deepEqual(planNames("", 3, []), []);
  assert.deepEqual(planNames("   ", 3, []), []);
  assert.deepEqual(planNames("Acc", 0, []), []);
});

test("prefix stem: the instant name without its number, in every language", () => {
  assert.equal(prefixStemOf("Profile 0"), "Profile");
  assert.equal(prefixStemOf("Профиль 0"), "Профиль");
  assert.equal(prefixStemOf("配置 0"), "配置");
});

test("os: one of the options the form's OS field offers", () => {
  for (const os of ["macOS", "Windows", "Linux", "Android"]) {
    assert.equal(bulkProblems(input({ os }), ctx()).os, undefined, os);
  }
  assert.equal(bulkProblems(input({ os: "Plan9" }), ctx()).os, "Choose an operating system");
  assert.equal(bulkProblems(input({ os: "" }), ctx()).os, "Choose an operating system");
});

test("folder: no folder, an existing one and a new name are all the form's own behaviour", () => {
  // The Folder field keeps a new name as typed (made at save): the model
  // puts no field problem on any folder value — its problems type has
  // no folder field at all.
  for (const folder of ["", "Shops", "A new folder"]) {
    assert.deepEqual(bulkProblems(input({ folder }), ctx()), {});
  }
});

test("shared settings: the starting point, proxy, extensions and tags must be the space's own", () => {
  assert.equal(bulkProblems(input({ templateId: "tpl-1" }), ctx()).template, undefined);
  assert.equal(bulkProblems(input({ templateId: "gone" }), ctx()).template, "That starting choice is no longer available");
  assert.equal(bulkProblems(input({ proxyId: "px-1" }), ctx()).proxy, undefined);
  assert.equal(bulkProblems(input({ proxyId: "gone" }), ctx()).proxy, "That proxy is no longer available");
  assert.equal(bulkProblems(input({ extensions: ["ext-1"] }), ctx()).extensions, undefined);
  assert.equal(bulkProblems(input({ extensions: ["gone"] }), ctx()).extensions, "One of the extensions is no longer available");
  assert.equal(bulkProblems(input({ tagIds: ["tag-1"] }), ctx()).tags, undefined);
  assert.equal(bulkProblems(input({ tagIds: ["gone"] }), ctx()).tags, "One of the tags is no longer available");
});

test("extensions: not judged while the library has not loaded (the form's rule)", () => {
  assert.equal(bulkProblems(input({ extensions: ["any"] }), ctx({ extensionIds: null })).extensions, undefined);
});

test("a batch the form would take has no problems", () => {
  assert.deepEqual(bulkProblems(input({
    quantity: "100", prefix: "Profile", folder: "Shops", os: "Android",
    templateId: "tpl-1", tagIds: ["tag-1"], proxyId: "px-1", extensions: ["ext-1"],
  }), ctx()), {});
});

test("the first problem follows the dialog's field order", () => {
  const many = bulkProblems(input({ quantity: "0", prefix: "", os: "Plan9" }), ctx());
  assert.equal(firstBulkProblem(many), many.quantity);
  const later = bulkProblems(input({ os: "Plan9", proxyId: "gone" }), ctx());
  assert.equal(firstBulkProblem(later), later.os);
  assert.equal(firstBulkProblem({}), null);
});
