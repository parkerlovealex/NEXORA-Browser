import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./support/app";
import { pickOption } from "./support/select";

// NodeMaven (Stage 2): the section the retired ProxyShard shop became.
// The mock now serves the nm_* command surface (src/dev/mock/handlers.ts)
// from fixtures, as it served ps_* before: the key rests in the mock
// state as the OS vault's stand-in, and nm_request answers the routes
// the panels call. A fresh mock stores no key, so the section opens on
// its setup card; `connect` goes through that card, as a user pasting
// a key does.
const KEY = "nmk_test_mock_00000000000000000000abcd";

type Mock = {
  state: { nm: { key: string } };
  log: { cmd: string; args: Record<string, unknown> }[];
};

/** Connects through the setup card with a key the mock recognises (nmk_…). */
async function connect(page: Page, key = KEY) {
  const setup = page.locator("[data-nm-key-setup]");
  await setup.getByLabel("NodeMaven API key").fill(key);
  await setup.getByRole("button", { name: "Save key" }).click();
  await expect(page.locator("[data-details='nodemaven-account']")).toBeVisible();
}

/** The nm_request calls of one route in the mock's log. */
const routeCalls = (page: Page, method: string, path: string) =>
  page.evaluate(
    ([m, p]) =>
      (window as unknown as { __shardxMock: Mock }).__shardxMock.log.filter(
        (e) => e.cmd === "nm_request" && e.args.method === m && e.args.path === p,
      ),
    [method, path] as const,
  );

const panel = (page: Page, id: string) => page.locator(`[data-nm-panel='${id}']`);

// ---- Navigation ---------------------------------------------------------------

test("the sidebar opens NodeMaven", async ({ page }) => {
  await openApp(page);
  await page.locator("[data-nav='nodemaven']").click();
  await expect(page.locator("main[data-section='nodemaven']")).toBeVisible();
  await expect(page.locator("[data-nm-key-setup]")).toBeVisible();
});

test("the palette opens NodeMaven, by its name and by its retired alias", async ({ page }) => {
  await openApp(page);
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const search = palette.getByRole("combobox", { name: "Search commands" });
  await page.keyboard.press("ControlOrMeta+k");
  await search.fill("NodeMaven");
  await palette.getByRole("option", { name: "NodeMaven" }).click();
  await expect(page.locator("main[data-section='nodemaven']")).toBeVisible();
  // The retired name still finds it (the hidden "proxyshard" alias).
  await page.keyboard.press("ControlOrMeta+k");
  await search.fill("proxyshard");
  await expect(palette.getByRole("option", { name: "NodeMaven" })).toBeVisible();
  await page.keyboard.press("Escape");
});

test("a legacy ProxyShard link lands on the NodeMaven section", async ({ page }) => {
  await openApp(page, { section: "proxyshard" });
  await expect(page.locator("main[data-section='nodemaven']")).toBeVisible();
  await expect(page.locator("[data-nm-key-setup]")).toBeVisible();
});

// ---- API-key setup --------------------------------------------------------------

test("saving a key connects the account and shows its facts", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  const setup = page.locator("[data-nm-key-setup]");
  await expect(setup.getByRole("heading", { name: "Connect NodeMaven" })).toBeVisible();
  await setup.getByLabel("NodeMaven API key").fill(KEY);
  await setup.getByRole("button", { name: "Save key" }).click();
  const account = page.locator("[data-details='nodemaven-account']");
  await expect(account).toBeVisible();
  // The key itself never comes back: presence and the masked hint only.
  await expect(account.locator("[data-detail='key'] [data-detail-value]")).toHaveText("••••abcd");
  await expect(account.locator("[data-detail='email'] [data-detail-value]")).toHaveText("owner@example.com");
  await expect(account.locator("[data-detail='traffic'] [data-detail-value]")).toHaveText("5 GB");
  await expect(panel(page, "generator")).toBeVisible();
});

test("a key the provider refuses shows the typed error, and no panel opens", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  const setup = page.locator("[data-nm-key-setup]");
  await setup.getByLabel("NodeMaven API key").fill("not-a-real-key-0000");
  await setup.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Invalid API key" })).toBeVisible();
  await expect(page.locator("[data-nm-panel]")).toHaveCount(0);
});

test("deleting the key asks first, and only then disconnects", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const account = page.locator("[data-details='nodemaven-account']");
  // The card's action row stands below the card, not inside it.
  await page.getByRole("button", { name: "Delete key" }).click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toHaveAccessibleName("Delete the NodeMaven API key?");
  // Cancelling keeps the connection.
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await expect(account.locator("[data-detail='email'] [data-detail-value]")).toHaveText("owner@example.com");
  // Confirming disconnects: the setup card is back and the vault is empty.
  await page.getByRole("button", { name: "Delete key" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete key" }).click();
  await expect(page.locator("[data-nm-key-setup]")).toBeVisible();
  const key = await page.evaluate(() => (window as unknown as { __shardxMock: Mock }).__shardxMock.state.nm.key);
  expect(key).toBe("");
});

// ---- Proxy generator ------------------------------------------------------------

test("the generator drills down the fixture locations and the check reports the exit", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const gen = panel(page, "generator");
  await expect(gen).toBeVisible();
  await pickOption(gen, "Country", "United States");
  await pickOption(gen, "Region", "California");
  await pickOption(gen, "City", "Los Angeles");
  // The assembled username follows the targeting, segment by segment
  // (the default quality filter rides along as its own segment).
  await expect(gen.getByLabel("Username")).toHaveValue("owner_example_com-country-us-region-california-city-los_angeles-filter-medium");
  // The string masks the password until the real one is typed for the check.
  await expect(gen.getByLabel("Proxy string")).toHaveValue(/:••••••••@gate\.nodemaven\.com:8080/);
  await gen.getByLabel("Proxy password for the check").fill("mock-pass-owner");
  await expect(gen.getByLabel("Proxy string")).toHaveValue(/:mock-pass-owner@gate\.nodemaven\.com:8080/);
  await gen.getByRole("button", { name: "Check location" }).click();
  const check = gen.locator("[data-nm-check]");
  await expect(check).toBeVisible();
  await expect(check).toContainText("Check status: ok");
  await expect(check).toContainText("Exit IP: 203.0.113.25");
  await expect(check).toContainText("Observed location: United States, California, Los Angeles, Mock ISP");
  await expect(check).toContainText("Location match: Yes");
  await expect(check).toContainText("Latency: 42 ms");
  expect(await routeCalls(page, "POST", "/proxy-checks/location")).toHaveLength(1);
});

// ---- Management panels ------------------------------------------------------------

test("sub-users: the list loads, a create lands in it, and delete asks first", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const subs = panel(page, "sub-users");
  await expect(subs).toContainText("shop_helper_1");
  await expect(subs).toContainText("Used 512 MB of 10 GB");
  // Create with a 2 GB cap: the API takes the limit in bytes.
  await subs.getByLabel("Username").fill("e2e_helper_1");
  await subs.getByLabel("Password").fill("mock-pass-e2e1");
  await subs.getByLabel("Traffic limit (GB)").fill("2");
  await subs.getByRole("button", { name: "Create sub-user" }).click();
  await expect(subs).toContainText("e2e_helper_1");
  const creates = await routeCalls(page, "POST", "/sub-users/");
  expect(creates).toHaveLength(1);
  expect(creates[0].args.body).toMatchObject({ proxy_username: "e2e_helper_1", is_traffic_limited: true, traffic_limit: 2 * 1024 ** 3 });
  // Delete asks first: nothing is sent until the confirm.
  const row = subs.locator("div.border-b", { has: page.getByText("shop_helper_1", { exact: true }) });
  await row.getByRole("button", { name: "Delete" }).click();
  const ask = page.getByRole("alertdialog");
  await expect(ask).toHaveAccessibleName("Delete this sub-user?");
  expect(await routeCalls(page, "DELETE", "/sub-users/")).toHaveLength(0);
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(subs).toContainText("shop_helper_1");
  await row.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete sub-user" }).click();
  await expect(subs).not.toContainText("shop_helper_1");
  const deletes = await routeCalls(page, "DELETE", "/sub-users/");
  expect(deletes).toHaveLength(1);
  expect(deletes[0].args.query).toMatchObject({ id: "sub-2" });
});

test("whitelist, API keys and webhooks render their fixtures", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const wl = panel(page, "whitelist");
  await expect(wl).toContainText("203.0.113.10");
  await expect(wl).toContainText("HTTP / residential");
  await expect(wl).toContainText("TTL 86400 s, ports: 1");
  const keys = panel(page, "api-keys");
  await expect(keys).toContainText("CI worker");
  const hooks = panel(page, "webhooks");
  await expect(hooks).toContainText("https://example.com/hooks/nodemaven");
  await expect(hooks).toContainText("balance.low");
});

test("statistics load on demand and render the fixture totals", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const stats = panel(page, "statistics");
  // Nothing is fetched until the load is asked for.
  expect(await routeCalls(page, "GET", "/statistics/data/")).toHaveLength(0);
  await stats.getByRole("button", { name: "Load statistics" }).click();
  await expect(stats).toContainText("Total data: 3.5 GB. Total requests: 4500.");
  await expect(stats).toContainText("example.com");
});

test("notifications list, and marking one read removes it", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const notes = panel(page, "notifications");
  await expect(notes).toContainText("Your traffic is running low");
  const row = notes.locator("div.border-b", { has: page.getByText("Your traffic is running low", { exact: true }) });
  await row.getByRole("button", { name: "Mark as read" }).click();
  await expect(notes).not.toContainText("Your traffic is running low");
  await expect(notes).toContainText("New locations are available");
  expect(await routeCalls(page, "DELETE", "/notifications/nt-1")).toHaveLength(1);
});

// ---- AI Brand Visibility (LLM) -----------------------------------------------------

test("the LLM balance is its own, and nothing submits until it is asked", async ({ page }) => {
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const llm = panel(page, "llm");
  await expect(llm).toBeVisible();
  // Opening the panel submits nothing and reads no balance.
  expect(await routeCalls(page, "POST", "/llm/submit/")).toHaveLength(0);
  expect(await routeCalls(page, "GET", "/llm/balance/")).toHaveLength(0);
  await llm.getByRole("button", { name: "Refresh balance" }).click();
  await expect(llm).toContainText("LLM credit balance: 250");
  // The proxy traffic on the account card is a different number, apart.
  await expect(page.locator("[data-detail='traffic'] [data-detail-value]")).toHaveText("5 GB");
  expect(await routeCalls(page, "POST", "/llm/submit/")).toHaveLength(0);
  // A submit happens only on the explicit action.
  await llm.getByLabel("Questions (one per line)").fill("What is NodeMaven?");
  await llm.getByLabel("Country").fill("United States");
  await llm.getByRole("button", { name: "Submit questions" }).click();
  await expect(llm).toContainText("What is NodeMaven?");
  await expect(llm).toContainText("chatgpt: success");
  expect(await routeCalls(page, "POST", "/llm/submit/")).toHaveLength(1);
});

// ---- Error states ---------------------------------------------------------------------

test("a failed statistics load surfaces the provider error", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __nmMockFail: Record<string, number> }).__nmMockFail = {
      "GET /statistics/data/": 1,
      "GET /statistics/requests/": 1,
      "GET /statistics/domains/": 1,
    };
  });
  await openApp(page, { section: "nodemaven" });
  await connect(page);
  const stats = panel(page, "statistics");
  await stats.getByRole("button", { name: "Load statistics" }).click();
  await expect(stats.getByRole("alert")).toHaveText(/Mock failure: GET \/statistics\//);
});
