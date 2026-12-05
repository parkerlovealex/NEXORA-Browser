import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./support/app";

// The dev mock must show the states the real backend produces, or the tests
// cannot see them (overview A3, "mock divergence").
type Internals = { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>; transformCallback: (cb: (e: { payload: unknown }) => void) => number };
type Mock = { state: Record<string, any> };
const invoke = (page: Page, cmd: string, args: Record<string, unknown> = {}) =>
  page.evaluate(([cmd, args]) => (window as unknown as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__.invoke(cmd as string, args as Record<string, unknown>), [cmd, args] as const);
const state = (page: Page) => page.evaluate(() => (window as unknown as { __shardxMock: Mock }).__shardxMock.state);

test("deleting a proxy leaves its profiles bound to the missing id, as the backend does", async ({ page }) => {
  await openApp(page);
  await invoke(page, "proxy_delete", { id: "px-jp-1" });
  const s = await state(page);
  expect(s.proxies.some((p: { id: string }) => p.id === "px-jp-1")).toBe(false);
  expect(s.profiles["c31d92f1"]._meta.proxy_id).toBe("px-jp-1");
});

test("the Trash keeps a profile seven days, as the backend does", async ({ page }) => {
  await openApp(page);
  await invoke(page, "profile_delete", { id: "f62a9d43" });
  const s = await state(page);
  const entry = s.trash.find((t: { id: string }) => t.id === "f62a9d43");
  expect(entry.expires_at - entry.deleted_at).toBe(7 * 86400);
  for (const t of s.trash) expect(t.expires_at - t.deleted_at).toBeLessThanOrEqual(7 * 86400);
});

test("store-changed carries the topic as a plain string, as the backend does", async ({ page }) => {
  await openApp(page);
  const seen = await page.evaluate(async () => {
    const w = window as unknown as { __TAURI_INTERNALS__: Internals; __seen: unknown[] };
    w.__seen = [];
    const id = w.__TAURI_INTERNALS__.transformCallback((e) => { w.__seen.push(e.payload); });
    await w.__TAURI_INTERNALS__.invoke("plugin:event|listen", { event: "store-changed", handler: id });
    await w.__TAURI_INTERNALS__.invoke("extension_delete", { id: "ublock" });
    return w.__seen;
  });
  expect(seen).toContain("extensions");
});

test("the fixtures hold no live-looking secrets or addresses", async ({ page }) => {
  await openApp(page);
  const s = await state(page);
  expect(s.psKey).toMatch(/^psk_test_mock_/);
  expect(s.api.token).toMatch(/^shx_mock_/);
  for (const p of s.proxies) {
    expect(p.host).toMatch(/\.example$|^(203\.0\.113|198\.51\.100|192\.0\.2)\./);
    if (p.password) expect(p.password).toMatch(/^mock-pass-/);
  }
  const me = (await invoke(page, "ps_me")) as { email: string };
  expect(me.email).toBe("you@example.com");
  // The NodeMaven fixtures follow the same rule: no key stored at
  // first, mock passwords, documentation addresses only.
  expect(s.nm.key).toBe("");
  for (const u of s.nm.subUsers) expect(u.proxy_password).toMatch(/^mock-pass-/);
  for (const w of s.nm.webhooks) expect(w.url).toMatch(/^https:\/\/example\.com\//);
});

test("the NodeMaven commands keep the key write-only and mask proxy passwords, as nodemaven.rs does", async ({ page }) => {
  await openApp(page);
  expect(await invoke(page, "nm_key_status")).toEqual({ present: false, hint: null });
  await invoke(page, "nm_set_key", { key: "nmk_test_mock_00000000000000000000abcd" });
  expect(await invoke(page, "nm_key_status")).toEqual({ present: true, hint: "••••abcd" });
  const account = (await invoke(page, "nm_validate_key")) as { email: string; proxyPasswordMasked: string };
  expect(account.email).toBe("owner@example.com");
  expect(account.proxyPasswordMasked).toBe("••••••••");
  const subs = (await invoke(page, "nm_request", { method: "GET", path: "/sub-users/" })) as { payload: { proxy_password: string }[] };
  for (const u of subs.payload) expect(u.proxy_password).toBe("••••••••");
  await expect(invoke(page, "nm_request", { method: "GET", path: "/not-an-operation" })).rejects.toThrow("outside the approved scope");
  await invoke(page, "nm_delete_key");
  expect(await invoke(page, "nm_key_status")).toEqual({ present: false, hint: null });
});

test("profile commands from the app announce no store change, and a clone is named as the backend names it", async ({ page }) => {
  await openApp(page);
  const heard = await page.evaluate(async () => {
    const w = window as unknown as { __TAURI_INTERNALS__: Internals };
    let n = 0;
    const handler = w.__TAURI_INTERNALS__.transformCallback(() => { n++; });
    await w.__TAURI_INTERNALS__.invoke("plugin:event|listen", { event: "store-changed", handler });
    const copy = (await w.__TAURI_INTERNALS__.invoke("profile_clone", { id: "f62a9d43" })) as { id: string; name: string };
    await w.__TAURI_INTERNALS__.invoke("profile_delete", { id: copy.id });
    await w.__TAURI_INTERNALS__.invoke("trash_restore", { id: copy.id });
    await w.__TAURI_INTERNALS__.invoke("profile_import", { payloads: [{ name: "Imported" }] });
    await new Promise((r) => setTimeout(r, 300));
    return { n, name: copy.name };
  });
  // The backend announces only writes through its HTTP API (src-tauri/src/api.rs).
  expect(heard).toEqual({ n: 0, name: "Sandbox (copy)" });
});
