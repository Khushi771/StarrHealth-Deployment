import { base } from "./server.mjs";
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(base);
  const search = page.getByRole("searchbox");
  await search.fill("CLM029");
  const details = page.waitForResponse((r) => r.url().endsWith("/details"));
  await page
    .getByRole("link", { name: /Open .*CLM029/ })
    .first()
    .click();
  const claim = await (await details).json();
  async function checkPage(n) {
    await page.waitForFunction((n) => {
      const image = document.querySelector(".sheet img");
      return image?.src.endsWith("/pages/" + n) && image.naturalWidth > 0;
    }, n);
    assert.equal(
      await page.getByLabel("Document page", { exact: true }).inputValue(),
      String(n),
    );
  }
  await checkPage(1);
  await button("Next document page").click();
  await checkPage(2);
  await button("Zoom in").click();
  await page.getByText("125%").waitFor();
  await button("Rotate clockwise").click();
  assert.match(
    await page.locator(".scanLayer").getAttribute("style"),
    /rotate\(90deg\)/,
  );
  await button("Reset view").click();
  await page.getByText("100%", { exact: true }).waitFor();
  const firstTab = page.locator(".panels button").first();
  assert.match(await firstTab.innerText(), /^Adjudication/);
  assert.equal(await firstTab.getAttribute("aria-pressed"), "true");
  await button("Extracted fields").click();
  const diagnosis = page
    .locator(".fact")
    .filter({ has: page.getByText("Diagnosis", { exact: true }) })
    .first();
  await diagnosis.locator(".sourceValue").click();
  await checkPage(claim.result.reconciliation.fields.diagnosis.page);
  const marker = page.locator(".sourceMark");
  await marker.waitFor();
  const original = await marker.boundingBox();
  const image = page.locator(".sheet img");
  const before = await image.boundingBox();
  await button("Zoom in").click();
  assert.ok(
    Math.abs((await marker.boundingBox()).width - original.width * 1.25) < 2,
  );
  await button("Rotate clockwise").click();
  const after = await image.boundingBox();
  const rotated = await marker.boundingBox();
  assert.ok(
    Math.abs(rotated.height - (original.width * after.height) / before.width) <
      2,
  );
  assert.ok(
    Math.abs(rotated.width - (original.height * after.width) / before.height) <
      2,
  );
  await button("Reset view").click();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator(".value.fact .source").first().click();
  await checkPage(claim.result.extraction.lines[0].page);
  await marker.waitFor();
  assert.ok((await marker.boundingBox()).width > 180);
  await button("Previous document page").click();
  assert.equal(await marker.count(), 0);
  const word = {
    text: "Room",
    confidence: 92,
    left: 0.1,
    top: 0.3,
    right: 0.2,
    bottom: 0.32,
  };
  const row = [word, { ...word, text: "rent" }, { ...word, text: "27,000.00" }];
  await page.route("**/pages/4/words", (route) =>
    route.fulfill({ json: [row, row] }),
  );
  await page.locator(".value.fact .source").first().click();
  await page.getByText(/No reliable text match/).waitFor();
  assert.equal(await marker.count(), 0);
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.getByRole("link", { name: "Claims queue" }).click();
  assert.equal(await search.inputValue(), "CLM029");
  const originalText = "नाम: सीमा शर्मा";
  const observation = claim.result.extraction.pages[0];
  observation.hindi = {
    original: originalText,
    english: "Name: Seema Sharma",
    handwritten: true,
    unclear: true,
  };
  await page.route("**/api/claims/hindi-demo/details", (route) =>
    route.fulfill({ json: claim }),
  );
  await page.route("**/pages/1/words?hindi=true", (route) =>
    route.fulfill({ json: [] }),
  );
  await page.goto(base + "/#claim/hindi-demo");
  await button("Extracted fields").click();
  await page.getByText("Handwritten Hindi · Original").waitFor();
  await page.getByText("Name: Seema Sharma").waitFor();
  await page.getByText(/Verify unclear text/).waitFor();
  const words = page.waitForRequest((request) =>
    request.url().endsWith("/words?hindi=true"),
  );
  await button(originalText).click();
  await words;
  await checkPage(1);
  await page.getByText(/No reliable text match/).waitFor();
  assert.deepEqual(errors, []);
  console.log("Detail browser checks passed");
} finally {
  await browser.close();
}
