import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { base } from "./server.mjs";

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const queue = page.waitForResponse((r) => r.url().includes("/api/claims?"));
  await page.goto(base);
  assert.equal((await queue).status(), 200);
  await page.getByText("Officer Demo", { exact: true }).waitFor();
  assert.equal(await page.getByText(/Sign in|Sign out/).count(), 0);
  await page.getByRole("button", { name: "Upload claim" }).click();
  await page.locator('input[type="file"]').first().waitFor({ state: "attached" });
  console.log("Anonymous queue and upload dialog passed");
} finally {
  await browser.close();
}
