import { expect, test } from "@playwright/test";
import { compactPageBundle } from "../src/compact-bundle.ts";

test("a Run can revisit a visible section beyond the text limit without widening private access", async ({
  page,
}) => {
  await page.route("https://fixture.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main><h1>Overview</h1><p>${"intro ".repeat(100)}</p><section data-private><h2>Statement</h2>private note</section><h2>Statement</h2><p data-sensitive>secret</p><p>Amount paid</p><h3>Taxes</h3><h3>Taxes</h3></main>`,
    }),
  );
  await page.goto("https://fixture.test/records");
  const read = async (sectionHint: string) =>
    (
      await page.evaluate(compactPageBundle, {
        text: 90,
        recipeHtml: 0,
        mode: "evidence" as const,
        sectionHint,
        jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
      })
    ).compactText;
  const original = await read("");
  expect(original).toContain("Overview");
  expect(original).not.toContain("Amount paid");
  const focused = await read("statement");
  expect(focused).toContain("Amount paid");
  expect(focused).not.toMatch(/private note|secret|Overview/);
  expect(await read("Taxes")).toBe(original);
  expect(await read(".*")).toBe(original);
});
