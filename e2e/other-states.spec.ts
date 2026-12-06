import { expect, test, type Page } from "@playwright/test";
import { openApp, pressCreate } from "./support/app";

const fail = (page: Page, cmds: Record<string, number>) => page.addInitScript((c) => { (window as unknown as { __shardxMockFail: Record<string, number> }).__shardxMockFail = c; }, cmds);
const failRoutes = (page: Page, routes: Record<string, number>) => page.addInitScript((r) => { (window as unknown as { __nmMockFail: Record<string, number> }).__nmMockFail = r; }, routes);

// ---- NodeMaven states ---------------------------------------------------------
// The ProxyShard state tests that stood here drove the retired section
// through the mock's ps_* states; the NodeMaven equivalents stand below,
// over the nm_* fixtures (src/dev/mock/handlers.ts). The mapping, test
// for test: no-key → "no key says what a key gives"; validation failure
// → "a validation that fails says why, and validating again fixes it"; a card
// that fails to load → the sub-users and (in nodemaven.spec.ts) the
// statistics Refresh tests; the Chinese failure → "the setup card is
// Chinese under a Chinese UI"; the residential-only account →
// "an account with nothing in it shows empty states, not errors";
// saving a new key → "saving a new key after a failure clears the
// failure". Two old tests have no equivalent and were not replaced: the
// orders status filter's stale-answer race and its switch-from-error
// reload — the NodeMaven panels load whole lists with no status filter,
// so there is no filtered answer to land stale; what they guarded (a
// failure offers a way back, an empty result says so) is covered by the
// Refresh and empty-state tests here.

type NmMock = {
  state: { nm: { key: string; frozen: boolean; account: { subscription: unknown; restrictions: unknown }; subUsers: unknown[]; apiKeys: unknown[]; whitelist: unknown[]; webhooks: unknown[]; notifications: unknown[] } };
  save: () => void;
};
const GOOD_KEY = "nmk_test_mock_00000000000000000000abcd";

/** Connects through the setup card, as a user pasting a key does. */
async function connectViaCard(page: Page, key = GOOD_KEY) {
  const setup = page.locator("[data-nm-key-setup]");
  await setup.getByLabel("NodeMaven API key").fill(key);
  await setup.getByRole("button", { name: "Save key" }).click();
  await expect(page.locator("[data-details='nodemaven-account']")).toBeVisible();
}

test("NodeMaven: no key says what a key gives", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  const setup = page.locator("[data-nm-key-setup]");
  await expect(setup.getByRole("heading", { name: "Connect NodeMaven" })).toBeVisible();
  await expect(setup).toContainText("secure credential vault");
  await expect(page.locator("[data-nm-panel]")).toHaveCount(0);
});

test("NodeMaven: a validation that fails says why, and validating again fixes it", async ({ page }) => {
  // The first validation of the saved key fails, as a provider hiccup.
  await fail(page, { nm_validate_key: 1 });
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page);
  await expect(page.getByRole("alert").filter({ hasText: "Mock failure: nm_validate_key" })).toBeVisible();
  const account = page.locator("[data-details='nodemaven-account']");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Mock failure: nm_validate_key" })).toHaveCount(0);
  await expect(account.locator("[data-detail='email'] [data-detail-value]")).toHaveText("owner@example.com");
});

test("NodeMaven: a panel that fails to load offers Refresh", async ({ page }) => {
  await failRoutes(page, { "GET /sub-users/": 1 });
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page);
  const subs = page.locator("[data-nm-panel='sub-users']");
  await expect(subs.getByRole("alert")).toHaveText("Mock failure: GET /sub-users/");
  await subs.getByRole("button", { name: "Refresh" }).click();
  await expect(subs).toContainText("shop_helper_1");
  await expect(subs.getByRole("alert")).toHaveCount(0);
});

test("NodeMaven: the setup card is Chinese under a Chinese UI", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("shardx.lang", "zh"));
  await openApp(page, { section: "nodemaven" });
  const setup = page.locator("[data-nm-key-setup]");
  await expect(setup.getByRole("heading", { name: "连接 NodeMaven" })).toBeVisible();
  await expect(setup.getByRole("button", { name: "保存密钥" })).toBeVisible();
});

test("NodeMaven: an account with nothing in it shows empty states, not errors", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page);
  await page.evaluate(() => {
    const m = (window as unknown as { __shardxMock: NmMock }).__shardxMock;
    m.state.nm.subUsers = [];
    m.state.nm.apiKeys = [];
    m.state.nm.whitelist = [];
    m.state.nm.webhooks = [];
    m.state.nm.notifications = [];
    m.save();
  });
  for (const id of ["sub-users", "api-keys", "whitelist", "webhooks", "notifications"]) {
    await page.locator(`[data-nm-panel='${id}']`).getByRole("button", { name: "Refresh" }).click();
  }
  await expect(page.locator("[data-nm-panel='sub-users']")).toContainText("No sub-users yet.");
  await expect(page.locator("[data-nm-panel='api-keys']")).toContainText("No API sub-keys yet.");
  await expect(page.locator("[data-nm-panel='whitelist']")).toContainText("No whitelisted IPs yet.");
  await expect(page.locator("[data-nm-panel='webhooks']")).toContainText("No webhooks yet.");
  await expect(page.locator("[data-nm-panel='notifications']")).toContainText("No notifications.");
  await expect(page.locator("[data-nm-panel] [role='alert']")).toHaveCount(0);
});

test("NodeMaven: a frozen account says its traffic is frozen", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page);
  await page.evaluate(() => {
    const m = (window as unknown as { __shardxMock: NmMock }).__shardxMock;
    m.state.nm.frozen = true;
    m.save();
  });
  const account = page.locator("[data-details='nodemaven-account']");
  await page.getByRole("button", { name: "Check key" }).click();
  await expect(account.locator("[data-detail='frozen'] [data-detail-value]")).toHaveText("Yes");
});

test("NodeMaven: saving a new key after a failure clears the failure", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page, "not-a-real-key-0000");
  await expect(page.getByRole("alert").filter({ hasText: "Invalid API key" })).toBeVisible();
  await expect(page.locator("[data-nm-panel]")).toHaveCount(0);
  const account = page.locator("[data-details='nodemaven-account']");
  await page.getByRole("button", { name: "Change key" }).click();
  await page.getByLabel("New NodeMaven API key").fill(GOOD_KEY);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid API key" })).toHaveCount(0);
  await expect(account.locator("[data-detail='email'] [data-detail-value]")).toHaveText("owner@example.com");
  await expect(page.locator("[data-nm-panel='generator']")).toBeVisible();
});

// The shapes that unmounted the whole app on the owner's real
// account (fix round, phase 2): /account/ can carry a null
// subscription or a null restriction list. Each one, bent into the
// mock's account before connecting, must now render as absent
// facts — the card falls back to the /users/me subscription
// status — with the section and every panel alive.
for (const bend of ["subscription", "restrictions", "both"] as const) {
  test(`NodeMaven: an account with a null ${bend} still renders`, async ({ page }) => {
    await openApp(page, { section: "nodemaven" });
    await page.evaluate((which) => {
      const m = (window as unknown as { __shardxMock: NmMock }).__shardxMock;
      if (which !== "restrictions") m.state.nm.account.subscription = null;
      if (which !== "subscription") m.state.nm.account.restrictions = null;
      m.save();
    }, bend);
    await connectViaCard(page);
    const account = page.locator("[data-details='nodemaven-account']");
    await expect(account.locator("[data-detail='email'] [data-detail-value]")).toHaveText("owner@example.com");
    if (bend === "restrictions") {
      await expect(account.locator("[data-detail='subscription'] [data-detail-value]")).toHaveText("Residential 20 GB (active)");
    } else {
      // No subscription object: the /users/me status stands in.
      await expect(account.locator("[data-detail='subscription'] [data-detail-value]")).toHaveText("active");
    }
    await expect(page.getByText("This panel ran into a problem.")).toHaveCount(0);
    await expect(page.locator("[data-nm-panel='notifications']")).toContainText("Your traffic is running low");
  });
}

test("NodeMaven: a panel that breaks shows its own error and Retry, the rest keep working", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connectViaCard(page);
  const hooksPanel = page.locator("[data-nm-panel='webhooks']");
  // Wait for the panel's first load to land, so the corruption
  // below is what its Refresh renders — not a race with mounting.
  await expect(hooksPanel).toContainText("https://example.com/hooks/nodemaven");
  // A webhook row whose events are not a list: the row's render
  // throws. Before the boundaries, that unmounted the whole app.
  await page.evaluate(() => {
    const m = (window as unknown as { __shardxMock: NmMock }).__shardxMock;
    m.state.nm.webhooks = [{ id: "wh-bad", url: "https://example.com/bad", events: null, description: "", enabled: true, last_delivery: null, created_at: "2026-08-01T00:00:00.000Z" }];
    m.save();
  });
  const hooks = page.locator("[data-nm-panel='webhooks']");
  await hooks.getByRole("button", { name: "Refresh" }).click();
  // The panel's own card is gone; its boundary shows the error and
  // Retry in its place.
  const broken = page.locator("[data-nm-boundary='webhooks']");
  await expect(broken.getByRole("alert")).toHaveText("This panel ran into a problem. The rest of this page is unaffected.");
  await expect(broken.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(hooks).toHaveCount(0);
  // The rest of the page kept working.
  await expect(page.locator("[data-details='nodemaven-account']")).toBeVisible();
  await expect(page.locator("[data-nm-panel='notifications']")).toContainText("Your traffic is running low");
  // Sound data again: Retry remounts the panel and it renders.
  await page.evaluate(() => {
    const m = (window as unknown as { __shardxMock: NmMock }).__shardxMock;
    m.state.nm.webhooks = [{ id: "wh-1", url: "https://example.com/hooks/nodemaven", events: ["balance.low"], description: "Low balance alerts", enabled: true, last_delivery: null, created_at: "2026-08-01T00:00:00.000Z" }];
    m.save();
  });
  await broken.getByRole("button", { name: "Retry" }).click();
  await expect(hooks).toContainText("https://example.com/hooks/nodemaven");
  await expect(broken).toHaveCount(0);
});

test("Profile Peek: a form that fails to load says so, Retry loads it, and the next profile loads", async ({ page }) => {
  // Armed once the page is idle: Profiles reads the timezones of the
  // profiles on tested proxies (the Location leak card) when it opens.
  await openApp(page);
  await page.evaluate(() => { (window as unknown as { __shardxMockFail: Record<string, number> }).__shardxMockFail = { profile_get: 1 }; });
  await page.locator("[role='row'][data-profile-id]", { hasText: "Sandbox" }).locator("[data-cell='name']").click();
  const peek = page.locator("aside[data-peek]");
  await expect(peek.getByText("Couldn’t load this profile")).toBeVisible();
  await peek.getByRole("button", { name: "Retry" }).click();
  // Peek only shows: the form it read is its Fingerprint rows.
  const os = peek.locator("[data-peek-section='fingerprint'] [data-property='os']");
  await expect(os).toBeVisible();
  await expect(peek.getByText("Couldn’t load this profile")).toHaveCount(0);
  await page.locator("[role='row'][data-profile-id]", { hasText: "Etsy craft shop" }).locator("[data-cell='name']").click();
  await expect(peek).toHaveAttribute("aria-label", "Peek: Etsy craft shop");
  await expect(os).toBeVisible();
});

test("Settings: a file that can't be read says so, and shows nothing until Retry reads it", async ({ page }) => {
  // Two reads at start, in either order: the profile list's (is the password switch on?) and this page's.
  await fail(page, { settings_get: 2 });
  await openApp(page, { section: "settings" });
  await expect(page.getByText("Couldn’t load settings")).toBeVisible();
  await expect(page.getByRole("switch", { name: /tray/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Couldn’t load settings")).toHaveCount(0);
  // The settings show once read; there is no Save to hold back (O6).
  await expect(page.getByRole("switch", { name: /tray/i })).toBeVisible();
});

test("Settings > API & MCP: API info that can't be read offers Retry", async ({ page }) => {
  // The sidebar's API status reads api_info too: fail every call until Retry.
  await fail(page, { api_info: 99 });
  await openApp(page, { section: "settings" });
  await page.getByRole("tab", { name: "API & MCP" }).click();
  await expect(page.getByText("Couldn’t load the API details")).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __shardxMockFail: Record<string, number> }).__shardxMockFail.api_info = 0; });
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("Couldn’t load the API details")).toHaveCount(0);
  // The base URL is back (it sits in a read-only field under this label).
  await expect(page.getByText("Base URL", { exact: true })).toBeVisible();
});

test("Assign proxies with no proxies points to the Proxies page", async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { __shardxMockEmpty: boolean }).__shardxMockEmpty = true; });
  await openApp(page);
  await page.getByRole("button", { name: "Skip" }).click();
  await page.getByRole("region", { name: "Get started" }).getByRole("button", { name: "New profile" }).click();
  await pressCreate(page);
  await page.locator("aside[data-peek]").getByRole("button", { name: "Close Peek" }).click();
  await page.locator("[role='row'][data-profile-id]").first().locator("[data-cell='checkbox'] input").check({ force: true });
  await page.getByRole("toolbar", { name: /selected/ }).getByRole("button", { name: /Change proxy/ }).click();
  await expect(page.getByRole("dialog")).toContainText("No proxies yet");
  await page.getByRole("dialog").getByRole("button", { name: "Go to proxies" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Proxies");
});
