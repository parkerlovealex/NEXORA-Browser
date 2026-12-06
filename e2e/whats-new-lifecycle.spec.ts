import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { openApp } from "./support/app";

// Phase 5.4.6.2 — the What's New announcement lifecycle, end to end:
// first install, upgrade, no-repeat, manual opening (sidebar + About),
// storage-failure retry behavior, release history, and the small
// viewport. The mock backend reports app version 2.0.3
// (`plugin:app|version` in src/dev/mock/handlers.ts); the gate compares
// it against the persisted seen version, which is what these seeds set.

const SEEN_KEY = "shardx-patchlog-seen-version";
const MOCK_VERSION = "2.0.3";

const patchlog = JSON.parse(
  readFileSync(new URL("../src/widgets/WhatsNewDialog/patchlog.json", import.meta.url), "utf8"),
) as { releases: { version: string; date: string }[] };
const expectedPickerLabels = patchlog.releases.map((r) => `v${r.version} (${r.date})`);

/** Seed the seen version only when absent, so a version the app itself
 *  records during the test survives a reload (the no-repeat arc). */
async function seedSeen(page: Page, version: string) {
  await page.addInitScript(
    ({ key, value }) => {
      if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
    },
    { key: SEEN_KEY, value: version },
  );
}

const whatsNewDialog = (page: Page) => page.getByRole("dialog", { name: /What’s new/ });

test("WN-01 first installation: no announcement, and the version is recorded", async ({ page }) => {
  await openApp(page, { onboarding: "fresh" });
  await expect(whatsNewDialog(page)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate((k) => localStorage.getItem(k), SEEN_KEY))
    .toBe(MOCK_VERSION);
});

test("WN-02/WN-04 upgrade: the dialog opens on the current release, with its real content", async ({ page }, testInfo) => {
  await seedSeen(page, "0.0.1");
  await openApp(page);
  const dialog = whatsNewDialog(page);
  await expect(dialog).toBeVisible();
  // The newest release in the log is the one shown first.
  await expect(dialog.getByRole("combobox")).toHaveText(expectedPickerLabels[0]);
  await expect(dialog.getByText("NodeMaven Integration")).toBeVisible();
  await expect(
    dialog.getByText("The ProxyShard section is now NodeMaven: the proxy account, configuration, sub-users, whitelist, webhooks and statistics are managed in the app, and the API key is kept in the credential vault of the operating system."),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("wn-upgrade-1280x800.png") });
});

test("WN-03 the announcement does not repeat on the next launch", async ({ page }) => {
  await seedSeen(page, "0.0.1");
  await openApp(page);
  const dialog = whatsNewDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(() => page.evaluate((k) => localStorage.getItem(k), SEEN_KEY))
    .toBe(MOCK_VERSION);
  await page.reload();
  await expect(page.locator("main [data-page-title]")).toBeAttached();
  await expect(whatsNewDialog(page)).toHaveCount(0);
});

test("WN-05/WN-06 the sidebar version item opens What's new, and Escape closes it", async ({ page }) => {
  await openApp(page);
  await expect(whatsNewDialog(page)).toHaveCount(0);
  await page.getByRole("button", { name: /NEXORA Browser v2\.0\.3/ }).click();
  const dialog = whatsNewDialog(page);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("WN-07 Settings → About opens What's new", async ({ page }) => {
  await openApp(page, { section: "settings" });
  await page.getByRole("tab", { name: "About" }).click();
  await page.getByRole("button", { name: "What’s new" }).click();
  await expect(whatsNewDialog(page)).toBeVisible();
});

test("WN-08 a failed seen-version write keeps the announcement for this launch (retry behavior)", async ({ page }) => {
  await page.addInitScript((key) => {
    localStorage.setItem(key, "0.0.1");
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k: string, v: string) {
      if (k === key) throw new Error("storage unavailable");
      return original.call(this, k, v);
    };
  }, SEEN_KEY);
  await openApp(page);
  // The gate could not record the version, so the update announcement
  // still shows now and will be offered again on the next launch —
  // the existing retry behavior, preserved exactly.
  await expect(whatsNewDialog(page)).toBeVisible();
});

test("WN-09 release history: the picker lists every release newest-first, and older releases render", async ({ page }) => {
  await seedSeen(page, "0.0.1");
  await openApp(page);
  const dialog = whatsNewDialog(page);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("combobox").click();
  await expect(page.getByRole("option")).toHaveText(expectedPickerLabels);
  await page.getByRole("option", { name: expectedPickerLabels[1] }).click();
  await expect(dialog.getByText("A refreshed identity and a stronger catalog")).toBeVisible();
  await dialog.getByRole("combobox").click();
  await page.getByRole("option", { name: expectedPickerLabels[2] }).click();
  await expect(dialog.getByText("Catalog Reliability on Windows")).toBeVisible();
});

test("the dialog chrome is localized (Russian)", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("shardx.lang", "ru");
    localStorage.setItem("shardx-patchlog-seen-version", "0.0.1");
  });
  await openApp(page);
  await expect(page.getByRole("dialog", { name: /Что нового/ })).toBeVisible();
});

test.describe("small viewport", () => {
  test.use({ viewport: { width: 1024, height: 680 } });

  test("WN-10 at 1024×680 the dialog fits, stays usable, and nothing overflows", async ({ page }, testInfo) => {
    await seedSeen(page, "0.0.1");
    await openApp(page);
    const dialog = whatsNewDialog(page);
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1024);
    expect(box!.y + box!.height).toBeLessThanOrEqual(680);
    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
    }));
    expect(overflow.doc).toBeLessThanOrEqual(0);
    expect(overflow.body).toBeLessThanOrEqual(0);
    await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("wn-upgrade-1024x680.png") });
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();
  });
});
