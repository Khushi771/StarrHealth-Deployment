import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { base } from "./server.mjs";

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  let signedIn = false;
  let requests = 0;
  await page.route("**/api/session", async (route) => {
    const request = route.request();
    if (request.method() === "DELETE") {
      signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (request.method() === "POST")
      signedIn = request.postDataJSON().password === "test-passphrase";
    return route.fulfill({
      status: signedIn ? 200 : 401,
      json: signedIn ? { role: "auditor", user: "audit1" } : {},
    });
  });
  page.on("request", (r) => {
    if (r.url().includes("/api/claims")) requests++;
  });
  await page.goto(base);
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function login(password) {
    await page.getByLabel("Officer ID").fill("audit1");
    await page.getByLabel("Passphrase").fill(password);
    await button("Sign in").click();
  }
  await login("invalid");
  await page.getByRole("alert").waitFor();
  assert.equal(requests, 0);
  await login("test-passphrase");
  await button("Sign out").waitFor();
  assert.equal(await button("Upload claim").count(), 0);
  await page.goto(base + "/#claim/day2-CLM001");
  await button("Chat").waitFor();
  assert.ok(await button("Chat").isDisabled());
  assert.equal(await button("Officer actions").count(), 0);
  await button("Sign out").click();
  await button("Sign in").waitFor();
  assert.equal(await page.locator(".viewer").count(), 0);
  console.log("Sign-in, read-only UI and logout passed");
} finally {
  await browser.close();
}
