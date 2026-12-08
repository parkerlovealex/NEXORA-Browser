import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// The engine's graph reaches the app's stores, which live partly in
// .tsx files Node's type stripping cannot load, and speaks over the
// desktop shell's IPC seam. This file teaches the loader the app's
// extensionless specifiers (as bulkCreate.test.ts does), transpiles
// .tsx with the repo's own compiler, and answers the IPC seam with a
// fake — the same seam src/entities/profile/model/api.test.ts fakes —
// so the run below drives the real stores and the real draw, with
// only the profile store's save boundary replaced (a recording fake)
// and the proxy commands answered.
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
    if (url.endsWith(".tsx")) {
      const src = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
        fileName: url,
      });
      return { format: "module", source: out.outputText, shortCircuit: true };
    }
    if (url.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

let proxyParseResult: unknown[] = [];
let proxySaveResult: unknown = { id: "px-new" };
const ipcCalls: string[] = [];
async function fakeInvoke(cmd: string): Promise<unknown> {
  ipcCalls.push(cmd);
  if (cmd === "space_state") return {};
  if (cmd === "enrich_picks_for_preset") return {};
  if (cmd === "host_screen") return null;
  if (cmd === "proxy_bulk_parse") return proxyParseResult;
  if (cmd === "proxy_save") return proxySaveResult;
  throw new Error(`unexpected command in test: ${cmd}`);
}
(globalThis as any).window = {
  __TAURI_INTERNALS__: { invoke: fakeInvoke },
  location: { search: "", href: "http://localhost/", pathname: "/" },
  addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true,
};
(globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const { runBulkCreate } = await import("./bulkEngine.ts");
const { useBulkCreate, submitBulkCreate } = await import("./useBulkCreate.ts");
const { useProfile } = await import("../../../entities/profile/index.ts");
const { useTemplates } = await import("../../../entities/template/index.ts");
const { useGpuCompat } = await import("../../../shared/model/gpuCompat.ts");
const { t } = await import("../../../shared/i18n/index.ts");

const winUa = (n: number) =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.${7000 + n}.0 Safari/537.36`;
const macUa = (n: number) =>
  `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.${8000 + n}.0 Safari/537.36`;
const fp = (id: string, platform: string, ua: string, cores: number) => ({
  id, label: id, platform, chrome: "158", gpu: "gpu", tag_color: "", builtin: true,
  payload: { navigator: { user_agent: ua, platform, hardware_concurrency: cores } },
});
const WIN_FPS = [1, 2, 3, 4].map((n) => fp(`win-${n}`, "Win32", winUa(n), 4 + n));
const MAC_FPS = [1, 2].map((n) => fp(`mac-${n}`, "MacIntel", macUa(n), 8 + n));

type CreateCall = { form: any; folder: string; tagIds: string[]; newTags: string[] };
let createCalls: CreateCall[] = [];
let remembered: string[] = [];

/** The recording save boundary: by default every creation lands, as
 *  the real createProfile reports it, and the profile joins the
 *  store — so the engine's per-profile name recheck sees it. */
function land(call: CreateCall): any {
  const meta: any = { id: `made-${createCalls.length}`, name: call.form.name, folder: call.folder };
  useProfile.setState((s: any) => ({ profiles: [...s.profiles, meta] }));
  return { meta, failed: null };
}

function resetWorld(over: { profiles?: any[]; fingerprints?: any[]; folderRegistry?: string[]; plan?: (call: CreateCall, n: number) => any } = {}): void {
  createCalls = [];
  remembered = [];
  ipcCalls.length = 0;
  proxyParseResult = [];
  proxySaveResult = { id: "px-new" };
  const plan = over.plan ?? ((call: CreateCall) => land(call));
  useProfile.setState({
    profiles: over.profiles ?? [],
    fingerprints: over.fingerprints ?? [...WIN_FPS, ...MAC_FPS],
    folderRegistry: over.folderRegistry ?? [],
    reload: async () => {},
    rememberFolder: (name: string) => {
      remembered.push(name);
      useProfile.setState((s: any) => ({ folderRegistry: [...s.folderRegistry, name] }));
    },
    createProfile: async (draft: CreateCall) => {
      createCalls.push(draft);
      return plan(draft, createCalls.length);
    },
  } as any);
  useTemplates.setState({ templates: [] } as any);
  useGpuCompat.setState({ loaded: true, byId: {} } as any);
}

const input = (over: Record<string, unknown> = {}): any => ({
  quantity: "3", prefix: "Bulk", folder: "", os: "Windows", templateId: null,
  color: "", tagIds: [], newTags: [], proxyId: null, newProxyLine: "",
  extensions: [], notes: "", ...over,
});

test("creates 1, 2, 10 and 100, each through the save boundary, under the planned names", async () => {
  for (const q of [1, 2, 10, 100]) {
    resetWorld();
    const outcome = await runBulkCreate(input({ quantity: String(q) }));
    assert.equal(outcome.cancelled, false);
    assert.equal(outcome.results.length, q);
    assert.ok(outcome.results.every((r) => r.ok), `quantity ${q}`);
    assert.equal(createCalls.length, q);
    assert.deepEqual(
      createCalls.map((c) => c.form.name),
      outcome.results.map((r) => r.name),
    );
    assert.deepEqual(
      outcome.results.map((r) => r.name),
      Array.from({ length: q }, (_, i) => `Bulk ${i + 1}`),
    );
  }
});

test("every profile of a 100 batch is drawn independently, and shares no object with its neighbours", async () => {
  resetWorld();
  const batch = input({
    quantity: "100", color: "blue", notes: "batch note", proxyId: "px-1",
    tagIds: ["tag-1"], newTags: ["fresh"], extensions: ["ext-1"],
  });
  const outcome = await runBulkCreate(batch);
  assert.ok(outcome.results.every((r) => r.ok));
  const forms = createCalls.map((c) => c.form);

  // Independent draws: the batch's (preset, user agent, cores) triples
  // vary — one fingerprint copied across the batch could not. With
  // four library entries the odds of a single value 100 times by
  // chance are below 4^-99.
  assert.ok(new Set(forms.map((f) => f.gpu_preset_id)).size >= 2);
  assert.ok(new Set(forms.map((f) => f.user_agent)).size >= 2);
  assert.ok(new Set(forms.map((f) => f.hardware_concurrency)).size >= 2);
  assert.ok(forms.every((f) => WIN_FPS.some((e) => e.id === f.gpu_preset_id)));

  // No shared objects: distinct form objects, and the batch's own
  // arrays are copied per profile, so mutating one profile's list
  // cannot reach another's — or the confirmed input's.
  assert.equal(new Set(forms).size, 100);
  assert.ok(forms.every((f) => f.extensions !== batch.extensions));
  assert.ok(createCalls.every((c) => c.tagIds !== batch.tagIds && c.newTags !== batch.newTags));
  assert.notEqual(createCalls[0].tagIds, createCalls[1].tagIds);
  forms[0].extensions.push("mutated");
  assert.deepEqual(forms[1].extensions, ["ext-1"]);
  assert.deepEqual(batch.extensions, ["ext-1"]);

  // The shared settings land identically on every profile.
  for (const c of createCalls) {
    assert.equal(c.form.color, "blue");
    assert.equal(c.form.notes, "batch note");
    assert.equal(c.form.proxy_id, "px-1");
    assert.deepEqual(c.form.extensions, c === createCalls[0] ? ["ext-1", "mutated"] : ["ext-1"]);
    assert.deepEqual(c.tagIds, ["tag-1"]);
    assert.deepEqual(c.newTags, ["fresh"]);
  }
});

test("the batch's OS decides the draw, and the starting point's settings land on every profile", async () => {
  resetWorld();
  const mac = await runBulkCreate(input({ quantity: "6", os: "macOS" }));
  assert.ok(mac.results.every((r) => r.ok));
  assert.ok(createCalls.every((c) => MAC_FPS.some((e) => e.id === c.form.gpu_preset_id)));

  resetWorld();
  useTemplates.setState({
    templates: [{
      id: "tpl-1", name: "Start", folder: "", tags: [], is_default: false, updated_at: 0,
      source: { library: null, os: "Windows" }, settings: { timezone: "Europe/London" },
    }],
  } as any);
  const started = await runBulkCreate(input({ quantity: "4", templateId: "tpl-1" }));
  assert.ok(started.results.every((r) => r.ok));
  assert.ok(createCalls.every((c) => c.form.timezone === "Europe/London"));
});

test("one profile's failure is reported, and the batch carries on past it", async () => {
  resetWorld({
    plan: (call, n) => (n === 4 ? { meta: null, error: "save-boom" } : land(call)),
  });
  const outcome = await runBulkCreate(input({ quantity: "10" }));
  assert.equal(createCalls.length, 10);
  assert.equal(outcome.results.filter((r) => r.ok).length, 9);
  assert.equal(outcome.results[3].ok, false);
  assert.equal(outcome.results[3].error, "save-boom");
  assert.equal(useProfile.getState().profiles.length, 9);
});

test("a creation that landed but failed a later step is reported failed, with its id", async () => {
  resetWorld({
    plan: (call, n) => (n === 2
      ? { meta: { id: "made-partly", name: call.form.name }, failed: { step: "folder", error: "folder-boom" } }
      : land(call)),
  });
  const outcome = await runBulkCreate(input({ quantity: "3" }));
  assert.deepEqual(outcome.results.map((r) => r.ok), [true, false, true]);
  assert.equal(outcome.results[1].id, "made-partly");
  assert.equal(outcome.results[1].error, "folder-boom");
});

test("a name taken while the batch runs fails that profile — never renamed, never overwritten", async () => {
  resetWorld({
    plan: (call, n) => {
      const made = land(call);
      if (n === 2) {
        // Another path creates the batch's fifth name mid-run.
        useProfile.setState((s: any) => ({ profiles: [...s.profiles, { id: "elsewhere", name: "Bulk 5" }] }));
      }
      return made;
    },
  });
  const outcome = await runBulkCreate(input({ quantity: "6" }));
  assert.equal(createCalls.length, 5);
  assert.ok(createCalls.every((c) => c.form.name !== "Bulk 5"));
  const fifth = outcome.results[4];
  assert.equal(fifth.name, "Bulk 5");
  assert.equal(fifth.ok, false);
  assert.equal(fifth.error, t("bulkCreate.nameTaken"));
  assert.equal(outcome.results.filter((r) => r.ok).length, 5);
});

test("a new Folder is made once for the batch, and an existing one never again", async () => {
  resetWorld();
  const outcome = await runBulkCreate(input({ quantity: "5", folder: "Fresh Folder" }));
  assert.ok(outcome.results.every((r) => r.ok));
  assert.deepEqual(remembered, ["Fresh Folder"]);
  assert.ok(createCalls.every((c) => c.folder === "Fresh Folder"));

  resetWorld({ folderRegistry: ["Fresh Folder"] });
  await runBulkCreate(input({ quantity: "3", folder: "Fresh Folder" }));
  assert.deepEqual(remembered, []);
  assert.ok(createCalls.every((c) => c.folder === "Fresh Folder"));
});

test("the stop signal ends the batch between profiles; the one in flight lands", async () => {
  resetWorld();
  const outcome = await runBulkCreate(input({ quantity: "10" }), { shouldStop: () => createCalls.length >= 3 });
  assert.equal(outcome.cancelled, true);
  assert.equal(outcome.results.length, 3);
  assert.ok(outcome.results.every((r) => r.ok));
  assert.equal(createCalls.length, 3);
});

test("a pasted proxy line is added once and taken by every profile", async () => {
  resetWorld();
  proxyParseResult = [{ host: "1.2.3.4", port: 8080 }];
  const outcome = await runBulkCreate(input({ quantity: "4", newProxyLine: "1.2.3.4:8080" }));
  assert.ok(outcome.results.every((r) => r.ok));
  assert.equal(ipcCalls.filter((c) => c === "proxy_bulk_parse").length, 1);
  assert.equal(ipcCalls.filter((c) => c === "proxy_save").length, 1);
  assert.ok(createCalls.every((c) => c.form.proxy_id === "px-new"));
});

test("an unusable proxy line fails the whole batch before anything is created", async () => {
  resetWorld();
  proxyParseResult = [];
  const outcome = await runBulkCreate(input({ quantity: "4", newProxyLine: "not a proxy" }));
  assert.equal(outcome.results.length, 4);
  assert.ok(outcome.results.every((r) => !r.ok && r.error));
  assert.equal(createCalls.length, 0);
});

test("no fingerprints to draw from: every profile fails, nothing is saved", async () => {
  resetWorld({ fingerprints: [] });
  const outcome = await runBulkCreate(input({ quantity: "3" }));
  assert.equal(createCalls.length, 0);
  assert.ok(outcome.results.every((r) => !r.ok && r.error === t("useProfile.noFingerprints")));
});

test("the store keeps the cap: 101 never starts; a valid batch runs and reports into the store", async () => {
  resetWorld();
  useBulkCreate.setState({
    open: true, tried: false, session: 7, running: false, run: null,
    input: input({ quantity: "101" }), opened: input({ quantity: "101" }),
  } as any);
  submitBulkCreate();
  assert.equal(createCalls.length, 0);
  assert.equal(useBulkCreate.getState().run, null);
  assert.equal(useBulkCreate.getState().running, false);

  useBulkCreate.setState({ input: input({ quantity: "2" }) } as any);
  submitBulkCreate();
  assert.equal(useBulkCreate.getState().running, true);
  for (let i = 0; i < 200 && useBulkCreate.getState().running; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const run = useBulkCreate.getState().run;
  assert.ok(run);
  assert.equal(run.results.length, 2);
  assert.ok(run.results.every((r) => r.ok));
  assert.equal(createCalls.length, 2);
});
