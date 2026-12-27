// Synthetic development fixtures. Kalam is a handwriting-style font.
import { chromium } from "playwright-core";
import { mkdir, readFile, writeFile } from "node:fs/promises";
const root = new URL("../../", import.meta.url);
const out = new URL("data/hindi/", root);
await mkdir(out, { recursive: true });
const cases = JSON.parse(
  await readFile(new URL("evaluations/hindi_cases.json", root), "utf8"),
);
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
  const fonts = await Promise.all(
    ["devanagari", "latin"].map(async (name) =>
      (
        await readFile(
          new URL(
            "frontend/node_modules/@fontsource/kalam/files/kalam-" +
              name +
              "-400-normal.woff2",
            root,
          ),
        )
      ).toString("base64"),
    ),
  );
  await page.evaluate(async (fonts) => {
    for (const [index, font] of fonts.entries()) {
      const face = new FontFace(
        "Ink" + index,
        "url(data:font/woff2;base64," + font + ")",
      );
      document.fonts.add(await face.load());
    }
  }, fonts);
  for (const [index, item] of cases.entries()) {
    const data = await page.evaluate(
      ({ index, item }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 960;
        canvas.height = 720;
        const c = canvas.getContext("2d");
        c.fillStyle = "#fffefa";
        c.fillRect(0, 0, 960, 720);
        c.fillStyle = "#222";
        c.font = "bold 34px sans-serif";
        c.fillText(item.heading, 52, 75);
        c.fillStyle = "#182964";
        c.font = "46px Ink0,Ink1,sans-serif";
        c.translate(72, 165);
        c.rotate([0, -0.04, 0.03, -0.02, 0.015, 0][index]);
        item.text
          .split("\n")
          .forEach((line, i) => c.fillText(line, (i % 2) * 8, 90 * i));
        return canvas.toDataURL().split(",")[1];
      },
      { index, item },
    );
    await writeFile(
      new URL(item.id + ".png", out),
      Buffer.from(data, "base64"),
    );
  }
} finally {
  await browser.close();
}
