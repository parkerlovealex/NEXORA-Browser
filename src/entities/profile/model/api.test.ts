import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { validateUaConsistency, type UaValidationInput } from "../lib/uaConsistency.ts";
import { classifyUa } from "./uaConfig.ts";

// The entry points under test (`./api.ts`, and the shared `invoke`
// wrapper beneath it) use the app's extensionless import specifiers,
// which Vite resolves but `node --test` cannot. Retry those specifiers
// with `.ts` appended — test-file plumbing only; no app file changes.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw e;
    }
  },
});

const { profileImport, profileSave } = await import("./api.ts");

/** Phase 4.3c.7, Item 1 — import/API write-boundary proofs.
 *
 *  The subject is the WIRING, not the validator (the validator itself is
 *  fixture-locked to Rust in uaConsistency.test.ts): the real entry points
 *  the app calls — `profileImport` (clipboard import, useProfile) and
 *  `profileSave` (the editor, create, and every internal re-save) — are
 *  driven through the real shared `invoke` wrapper, with the Tauri IPC
 *  seam faked at exactly the place the dev mock fakes it
 *  (`window.__TAURI_INTERNALS__.invoke`, src/dev/mock/install.ts).
 *
 *  The fake backend mirrors the Rust write boundary's decision
 *  (src-tauri/src/ua_check.rs `enforce`): classify the stored ua_config
 *  (invalid fails closed), extract the validation input the way
 *  `input_of` does, run the shared validator, and block on error
 *  findings (legacy profiles block on H1 only). One layer is NOT
 *  mirrored: the catalog re-derivation check — it no-ops unless the
 *  profile carries a catalog selection (crates/ua-validation
 *  catalog.rs: `selected` absent or null returns Ok), and every payload
 *  below is selection-free, so the mirror is exact for these cases.
 *  The authoritative Rust enforcement itself is covered by the Rust
 *  tests (CI); what is proven here is that no TS entry point reaches
 *  the backend around that boundary, and that a boundary refusal
 *  reaches the caller as a refusal.
 *
 *  Rust path audit behind these tests (read at aafb8481): the
 *  `profile_import` command funnels into `space::profile::save`, whose
 *  first act is `ua_check::enforce`; `profile_save` lands in the same
 *  `save`; the HTTP API's create/edit/temporary/template handlers land
 *  in `save` or in `save_profile_here`, which calls `enforce` itself.
 */

const ENGINE_MAJOR = 158; // the fixtures' installed engine (ua-validation-fixtures.json)

const UA_WIN_158 =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const UA_WIN_140 =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const UA_MAC_158 =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

/** A stored profile as the backend receives it (StoredProfile: `_meta`
 *  plus the fingerprint config flattened beside it). */
const stored = (over: Record<string, any> = {}): any => ({
  _meta: { id: "" },
  navigator: { user_agent: UA_WIN_158, platform: "Win32" },
  ...over,
});

const NORMAL = { schema_version: 1, mode: "browser", custom_override: false, selected: null };
const MANUAL = { schema_version: 1, mode: "browser", custom_override: true, selected: null };

/** Verbatim from src-tauri/src/ua_check.rs (the INVALID finding's message). */
const INVALID_MESSAGE = "The stored ua_config is malformed; the write is rejected and the original data is preserved.";

/** `ua_check::enforce`, mirrored (see the header for the one no-op layer). */
function fakeEnforce(profile: any): void {
  const cls = classifyUa(profile?.ua_config);
  if (cls === "invalid") {
    throw `UA validation failed: ${JSON.stringify({
      error: "ua_validation_failed",
      class: "invalid",
      legacy: false,
      findings: [{ code: "INVALID", severity: "error", message: INVALID_MESSAGE }],
    })}`;
  }
  const cfg = profile?.ua_config ?? null;
  const nav = profile?.navigator ?? {};
  const input: UaValidationInput = {
    userAgent: typeof nav.user_agent === "string" ? nav.user_agent : "",
    clientHints: profile?.client_hints && typeof profile.client_hints === "object" ? profile.client_hints : null,
    uaConfig: cfg,
    profileOs: cfg?.selected?.platform ?? (typeof nav.platform === "string" ? nav.platform : null),
    engineMajor: ENGINE_MAJOR,
    screen:
      profile?.screen?.width > 0 && profile?.screen?.height > 0
        ? { w: profile.screen.width, h: profile.screen.height }
        : null,
  };
  const findings = validateUaConsistency(input);
  const legacy = cls === "legacy";
  const blocking = findings.filter((f) => f.severity === "error" && (!legacy || f.code === "H1"));
  if (blocking.length > 0) {
    throw `UA validation failed: ${JSON.stringify({ error: "ua_validation_failed", class: cls, legacy, findings })}`;
  }
}

type Call = { cmd: string; args: any };
const calls: Call[] = [];

/** The fake backend behind the IPC seam: only the two write commands
 *  and the edition read the shared wrapper asks for first. */
async function fakeInvoke(cmd: string, args: any): Promise<any> {
  calls.push({ cmd, args });
  if (cmd === "space_state") return {}; // no edition known: writes go as asked
  if (cmd === "profile_import") {
    // lib.rs `profile_import`: each payload in turn through the boundary;
    // the first refusal fails the whole command.
    for (const payload of args.payloads) fakeEnforce(payload);
    return args.payloads.length;
  }
  if (cmd === "profile_save") {
    fakeEnforce(args.payload);
    return { id: args.payload?._meta?.id || "created-id" };
  }
  throw new Error(`unexpected command in test: ${cmd}`);
}

(globalThis as any).window = { __TAURI_INTERNALS__: { invoke: fakeInvoke } };

const writes = () => calls.filter((c) => c.cmd !== "space_state");
const refusedWith = (code: string) => (e: unknown) => {
  const s = String(e);
  assert.ok(s.includes("UA validation failed"), `expected a UA validation refusal, got: ${s}`);
  assert.ok(s.includes(`"code":"${code}"`), `expected finding ${code} in: ${s}`);
  return true;
};

test("import: a valid profile is accepted and counted (proof 5)", async () => {
  calls.length = 0;
  const n = await profileImport([stored()]);
  assert.equal(n, 1);
  assert.deepEqual(writes().map((c) => c.cmd), ["profile_import"]);
});

test("import: payloads reach the profile_import command verbatim (proof 2)", async () => {
  calls.length = 0;
  const payloads = [stored(), stored({ ua_config: MANUAL, navigator: { user_agent: UA_WIN_140, platform: "Win32" } })];
  const n = await profileImport(payloads);
  assert.equal(n, 2); // the manual override's engine mismatch is exempt (H2), so both land
  assert.equal(writes().length, 1);
  assert.deepEqual(writes()[0].args, { payloads });
});

test("import: an unparseable UA is rejected — H1 blocks even a legacy profile (proof 1)", async () => {
  await assert.rejects(profileImport([stored({ navigator: { user_agent: "not a user agent", platform: "Win32" } })]), refusedWith("H1"));
});

test("import: an engine-mismatched UA is rejected for a normal profile (proofs 1, 2)", async () => {
  await assert.rejects(
    profileImport([stored({ ua_config: NORMAL, navigator: { user_agent: UA_WIN_140, platform: "Win32" } })]),
    refusedWith("H2"),
  );
});

test("import: a UA contradicting the profile's OS is rejected (proof 1)", async () => {
  await assert.rejects(
    profileImport([stored({ ua_config: NORMAL, navigator: { user_agent: UA_MAC_158, platform: "Win32" } })]),
    refusedWith("H3"),
  );
});

test("import: a malformed ua_config fails closed (proof 1)", async () => {
  await assert.rejects(profileImport([stored({ ua_config: { schema_version: 2, mode: "browser" } })]), refusedWith("INVALID"));
});

test("import: a batch stops at the first refusal (proof 1)", async () => {
  await assert.rejects(
    profileImport([stored(), stored({ navigator: { user_agent: "not a user agent", platform: "Win32" } })]),
    refusedWith("H1"),
  );
});

test("equivalence: the same invalid payload is refused identically by import and by save (proof 3)", async () => {
  const bad = stored({ ua_config: NORMAL, navigator: { user_agent: UA_WIN_140, platform: "Win32" } });
  const viaImport = await profileImport([bad]).then(() => null, (e) => String(e));
  const viaSave = await profileSave(bad).then(() => null, (e) => String(e));
  assert.ok(viaImport !== null && viaSave !== null, "both entry points must refuse");
  assert.equal(viaImport, viaSave);
});

test("equivalence: a valid payload is accepted by save as by import (proofs 3, 5)", async () => {
  calls.length = 0;
  const meta: any = await profileSave(stored());
  assert.equal(meta.id, "created-id");
  assert.deepEqual(writes().map((c) => c.cmd), ["profile_save"]);
  assert.deepEqual(writes()[0].args.payload, stored());
});

test("re-save: an existing profile re-saved whole passes the same boundary (proof 4)", async () => {
  const existing = stored({ _meta: { id: "p-existing", rev: 3 } });
  const meta: any = await profileSave(existing);
  assert.equal(meta.id, "p-existing");
  await assert.rejects(
    profileSave(stored({ _meta: { id: "p-existing", rev: 3 }, navigator: { user_agent: "not a user agent", platform: "Win32" } })),
    refusedWith("H1"),
  );
  await assert.rejects(profileSave(stored({ _meta: { id: "p-existing", rev: 3 }, ua_config: "garbage" })), refusedWith("INVALID"));
});
