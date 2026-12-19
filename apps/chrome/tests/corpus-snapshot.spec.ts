import { expect, test, type Page } from "@playwright/test";

import {
  CORPUS_HTML_BUDGET,
  CORPUS_PATH_PATTERN,
  corpusPageUrl,
  readCorpusHtml,
} from "../src/corpus-snapshot.ts";

const url = "https://shop.example/orders?token=FIXTURE_PAGE_SECRET#private";

async function read(
  page: Page,
  expectedUrl = url,
  budget = CORPUS_HTML_BUDGET,
) {
  // Pass the same standalone function and arguments as chrome.scripting.
  return page.evaluate<ReturnType<typeof readCorpusHtml>>(
    `(${readCorpusHtml.toString()})(...${JSON.stringify([
      expectedUrl,
      CORPUS_PATH_PATTERN,
      budget,
    ])})`,
  );
}

test("corpus keeps rendered order structure and strips active and credential-bearing markup", async ({
  page,
}) => {
  await page.route("**/*", (route) =>
    route.request().url() === url.split("#")[0]
      ? route.fulfill({
          contentType: "text/html",
          body: `<!doctype html>
            <base href="https://other.example/">
            <meta http-equiv="refresh" content="999; url=https://other.example/FIXTURE_META_SECRET">
            <main data-access-token="FIXTURE_DATA_SECRET">
              <table><thead><tr><th colspan="2">Order items</th></tr></thead>
              <tbody><tr><td id="item"></td><td>$10.00</td></tr></tbody></table>
              <a href="/orders/123-456?sig=FIXTURE_LINK_SECRET#fragment"
                 onclick="FIXTURE_HANDLER_SECRET">Details</a>
              <a href="/reset-password/FIXTURE_PATH_SECRET">Reset</a>
              <a href="https://member:FIXTURE_USERINFO_SECRET@shop.example/orders">Account</a>
              <a href="javascript:FIXTURE_JS_SECRET">Unsafe link</a>
              <form action="/FIXTURE_ACTION_SECRET">
                <input type="hidden" value="FIXTURE_HIDDEN_SECRET">
                <input type="password" value="FIXTURE_PASSWORD_SECRET">
                <textarea>FIXTURE_TEXTAREA_SECRET</textarea>
                <select><option selected>FIXTURE_SELECT_SECRET</option></select>
              </form>
              <div contenteditable>FIXTURE_EDITABLE_SECRET</div>
              <div style="display:none">FIXTURE_CSS_SECRET</div>
              <template>FIXTURE_TEMPLATE_SECRET</template>
              <p>Authorization: Bearer FIXTURE_BEARER_SECRET</p>
              <p>https://shop.example/orders?token=FIXTURE_TEXT_URL_SECRET</p>
              <!-- FIXTURE_COMMENT_SECRET -->
            </main>
            <script>
              document.querySelector("#item").textContent = "Fixture kettle";
              const privateValue = "FIXTURE_SCRIPT_SECRET";
            </script>`,
        })
      : route.abort(),
  );
  await page.goto(url);
  const result = await read(page);
  if ("error" in result) throw new Error(result.error);
  expect(result.html).toContain('<th colspan="2">Order items</th>');
  expect(result.html).toContain("<td>Fixture kettle</td><td>$10.00</td>");
  expect(result.html).toContain(
    '<a href="https://shop.example/orders/123-456">Details</a>',
  );
  expect(result.html).toContain("<a>Unsafe link</a>");
  expect(result.html).not.toMatch(/FIXTURE_[A-Z_]+_SECRET/u);
  expect(result.html).not.toMatch(
    /<(?:script|form|meta|input|textarea|select)\b/u,
  );
  expect(corpusPageUrl(url)).toBe("https://shop.example/orders");
  expect(
    corpusPageUrl(
      "https://shop.example/orders/" + "b".repeat(32) + "?session=private",
    ),
  ).toBe("https://shop.example/orders/_opaque");
  expect(corpusPageUrl("https://shop.example/token/opaque")).toBeNull();
});

test("corpus refuses route drift and oversized encoded HTML without returning a partial", async ({
  page,
}) => {
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>${"é".repeat(80)} &amp; order</main>`,
    }),
  );
  await page.goto(url);
  expect(await read(page, "https://shop.example/other")).toEqual({
    error: "unreadable",
  });
  expect(await read(page, url, 190)).toEqual({ error: "oversize" });
});
