import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { base } from "./server.mjs";

const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(9000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  const button = (name) => page.getByRole("button", { name, exact: true });
  const calls = [];
  await page.route("**/api/claims/*/chat", (route) => {
    const data = route.request().postDataJSON();
    calls.push(data);
    return route.fulfill({
      json: {
        mode: "local",
        topics: ["diagnosis"],
        answer: "Diagnosis: Kidney stones.",
        sources: [
          {
            field: "diagnosis",
            title: "Diagnosis",
            page: 2,
            value: "Kidney stones",
          },
        ],
        clauses: [{ title: "Policy · §2.1", text: "Example wording" }],
      },
    });
  });
  await page.goto(base + "/#claim/day2-CLM029");
  await button("Chat").click();
  await button("Summarize this claim").click();
  await page.getByText("Diagnosis: Kidney stones.", { exact: true }).waitFor();
  await page.getByText("Policy · §2.1").click();
  await page.getByText("Example wording").waitFor();
  await button("Diagnosis · p. 2").click();
  assert.equal(
    await page.getByLabel("Document page", { exact: true }).inputValue(),
    "2",
  );
  await button("Extracted fields").click();
  await button("Chat").click();
  const input = page.getByLabel("Ask a question");
  await input.fill("What about the procedure?");
  await input.press("Enter");
  await page.locator(".reply").nth(1).waitFor();
  assert.deepEqual(calls[1].previous_topics, ["diagnosis"]);
  assert.ok(Number.isInteger(calls[0].revision));
  await page.setViewportSize({ width: 375, height: 812 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await button("Clear conversation").click();
  assert.equal(await page.locator(".reply").count(), 0);
  await button("Any fraud alerts?").click();
  await page.locator(".reply").waitFor();
  await page.goto(base + "/#claim/day2-CLM001");
  await button("Chat").click();
  await page.getByText("Ask about day2-CLM001").waitFor();
  assert.equal(await page.locator(".reply").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Claim chat checks passed");
} finally {
  await browser.close();
}
