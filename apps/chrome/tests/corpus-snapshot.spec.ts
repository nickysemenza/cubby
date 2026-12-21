import { expect, test, type Page } from "@playwright/test";
import { settleImages } from "../src/page-archive.ts";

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

const imageFixture = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="80">
  <rect width="320" height="80" fill="teal"/>
</svg>`;

test("corpus preserves product markup and thumbnails only loaded origin-clean images", async ({
  page,
}) => {
  const requests: string[] = [];
  await page.route("**/*", (route) => {
    const request = new URL(route.request().url());
    requests.push(request.href);
    if (request.pathname.endsWith(".svg"))
      return route.fulfill({
        contentType: "image/svg+xml",
        body: imageFixture,
        headers:
          request.pathname === "/cors.svg"
            ? { "access-control-allow-origin": "*" }
            : {},
      });
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html>
        <table><tbody><tr>
          <td data-label='Item &amp; part'>
            <img src="https://cdn.example/tainted.svg?token=FIXTURE_TAINT_SECRET" alt="Packaging">
            <a href="/products/kettle?token=FIXTURE_PRODUCT_SECRET"><img id="product" loading="lazy"
              src="/kettle.svg?sig=FIXTURE_IMAGE_QUERY_SECRET#fragment" width="120" height="30"
              alt='Kettle &amp; "lid" token=FIXTURE_ALT_SECRET'></a>
            <img alt="Swatch" src="https://cdn.example/placeholder.svg" crossorigin="anonymous"
              srcset="https://cdn.example/cors.svg?key=FIXTURE_SRCSET_SECRET 1x">
            <img alt="Credential URL" src="https://member:FIXTURE_USERINFO_SECRET@cdn.example/item.svg">
            <img alt="Credential route" src="https://cdn.example/token/FIXTURE_PATH_SECRET.svg">
            <img alt="Hidden image" hidden src="/hidden.svg">
            <img alt="Unloaded" loading="lazy" width="10" height="10" style="position:absolute;top:100000px" src="/unloaded.svg">
          </td>
          <td data-label="token=FIXTURE_LABEL_SECRET">
            <time datetime="2026-12-19T14:10:00-08:00">Dec 19</time>
            <time datetime="FIXTURE_DATETIME_SECRET">Shipping</time>
            <select name="options[Color]">
              <option selected>Red</option>
              <option value="FIXTURE_VALUE_SECRET" label="Blue &amp; white">Internal label</option>
            </select>
          </td>
        </tr></tbody></table>`,
    });
  });
  await page.goto(url);
  await page
    .locator("#product")
    .evaluate((image: HTMLImageElement) => image.decode());
  await page
    .locator('img[alt="Swatch"]')
    .evaluate((image: HTMLImageElement) => image.decode());
  await page.locator("select").evaluate((select: HTMLSelectElement) => {
    select.selectedIndex = 1;
  });
  const before = [...requests];
  const result = await read(page);
  expect(requests).toEqual(before);
  expect(requests.some((request) => request.endsWith("/unloaded.svg"))).toBe(
    false,
  );
  if ("error" in result) throw new Error(result.error);
  expect(result.html).toContain('<td data-label="Item &amp; part">');
  expect(result.html).toContain(
    '<time datetime="2026-12-19T14:10:00-08:00">Dec 19</time>',
  );
  expect(result.html).toContain("<time>Shipping</time>");
  expect(result.html).toContain(
    '<select aria-label="options[Color]"><option selected>Blue &amp; white</option></select>',
  );
  expect(result.html).toContain(
    '<img alt="Packaging" src="https://cdn.example/tainted.svg" width="320" height="80">',
  );
  expect(result.html).toContain(
    '<img alt="Unloaded" src="https://shop.example/unloaded.svg" width="10" height="10">',
  );
  expect(result.html).toContain('<img alt="Credential URL">');
  expect(result.html).toMatch(
    /<img alt="Credential route"(?: width="320" height="80")?>/u,
  );
  expect(result.html).not.toContain("Hidden image");
  expect(result.html).not.toMatch(/FIXTURE_[A-Z_]+_SECRET|\bsrcset=/u);
  expect(result.html).toMatch(
    /<a href="https:\/\/shop\.example\/products\/kettle"><img alt="Kettle &amp; &quot;lid&quot; \[redacted\]" src="https:\/\/shop\.example\/kettle\.svg" width="120" height="30" data-cubby-thumbnail="data:image\/jpeg;base64,[^"]+"><\/a>/u,
  );
  expect(result.html).toContain(
    '<img alt="Swatch" src="https://cdn.example/cors.svg" width="320" height="80" data-cubby-thumbnail=',
  );
  const thumbnails = [
    ...result.html.matchAll(
      /data-cubby-thumbnail="(data:image\/jpeg;base64,[^"]+)"/gu,
    ),
  ];
  expect(thumbnails).toHaveLength(2);
  for (const [, data] of thumbnails) {
    expect(
      await page.evaluate(async (src) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      }, data!),
    ).toEqual([160, 40]);
  }

  const markupOnly = result.html.replace(/ data-cubby-thumbnail="[^"]+"/gu, "");
  const wireBytes =
    Buffer.byteLength(
      JSON.stringify(markupOnly).replace(/[<>&\u2028\u2029]/gu, "______"),
    ) - 2;
  expect(await read(page, url, wireBytes)).toEqual({ html: markupOnly });
});

test("corpus caps aggregate thumbnail wire bytes while retaining later order text", async ({
  page,
}) => {
  // A deterministic noise raster makes each encoded thumbnail large enough
  // to hit the aggregate budget before reaching the candidate cap.
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 160;
    const context = canvas.getContext("2d")!;
    const pixels = context.createImageData(160, 160);
    let seed = 42;
    for (let index = 0; index < pixels.data.length; index += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      pixels.data[index] = seed >>> 24;
      pixels.data[index + 1] = (seed >>> 16) & 255;
      pixels.data[index + 2] = (seed >>> 8) & 255;
      pixels.data[index + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page.route("**/*", (route) =>
    route.request().url().endsWith("/texture.png")
      ? route.fulfill({
          contentType: "image/png",
          body: Buffer.from(png!, "base64"),
        })
      : route.fulfill({
          contentType: "text/html",
          body: `${'<img src="/texture.png">'.repeat(64)}<p>Order total</p>`,
        }),
  );
  await page.goto(url);
  const result = await read(page);
  if ("error" in result) throw new Error(result.error);
  const attrs = result.html.match(/ data-cubby-thumbnail="[^"]+"/gu) ?? [];
  expect(attrs.length).toBeGreaterThan(0);
  expect(attrs.length).toBeLessThan(64);
  const wireBytes = Buffer.byteLength(attrs.join("")) + attrs.length * 2;
  expect(wireBytes).toBeLessThanOrEqual(128 * 1024);
  expect(wireBytes + Buffer.byteLength(attrs[0]!) + 2).toBeGreaterThan(
    128 * 1024,
  );
  expect(result.html.match(/<img /gu)).toHaveLength(64);
  expect(result.html).toContain("<p>Order total</p>");
});

test("corpus keeps content fading in on a background tab", async ({ page }) => {
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<main>
    <div id="enter"><h1>Sample kettle</h1><input value="SECRET"></div>
    <div style="opacity:0">Invisible</div>
    <div id="leave" style="opacity:0">Leaving</div>
    <div id="paused" style="opacity:0">Paused</div>
    <div aria-hidden="true"><div id="nested">Hidden</div></div>
  </main>`,
    }),
  );
  await page.goto(url);
  await page.evaluate(() => {
    for (const id of ["enter", "leave", "paused", "nested"]) {
      const el = document.getElementById(id)!;
      const animation = el.animate(
        { opacity: id === "leave" ? [0, 0] : [0, 1] },
        { delay: 1500, duration: 500, fill: "both" },
      );
      if (id === "paused") animation.pause();
    }
  });
  const result = await read(page);
  if (!("html" in result)) throw new Error("Expected snapshot");
  expect(result.html).toContain("<h1>Sample kettle</h1>");
  expect(result.html).not.toMatch(/SECRET|Invisible|Leaving|Paused|Hidden/);
});

test("corpus retains visible thumbnails inside redundant links without their text or destination", async ({
  page,
}) => {
  await page.route("**/*", (route) =>
    route.request().resourceType() === "image"
      ? route.fulfill({ contentType: "image/svg+xml", body: imageFixture })
      : route.fulfill({
          contentType: "text/html",
          body: `<main>
            <a aria-hidden="true" tabindex="-1" href="/private">
              <div><img src="/visible.svg?token=SECRET" alt="Blue pot"></div>
              SECRET<select name="size"><option selected>SECRET</option></select>
              <span style="opacity:0"><img src="/invisible.svg"></span>
              <img hidden src="/hidden.svg">
            </a>
            <a href="/pot">Blue pot</a>
            <div aria-hidden="true"><img src="/hidden-panel.svg"></div>
          </main>`,
        }),
  );
  await page.goto(url);
  const result = await read(page);
  if (!("html" in result)) throw new Error("Expected snapshot");
  expect(result.html).toContain('src="https://shop.example/visible.svg"');
  expect(result.html).toContain(
    '<a href="https://shop.example/pot">Blue pot</a>',
  );
  expect(result.html).not.toMatch(/SECRET|private|invisible|hidden/);
});

test("only archive reveal loads an unambiguous lazy photo from a known gallery", async ({
  page,
}) => {
  const gallery = "https://cdn.example/photos/";
  const requests: string[] = [];
  await page.route("**/*", async (route) => {
    const dest = route.request().url();
    if (route.request().resourceType() === "document") {
      const slots = [
        'data-src="' + gallery + 'one.webp"',
        'data-imgurl="' + gallery + 'wanted.webp"',
        'data-src="' + gallery + 'signed.webp?key=secret"',
        'data-src="https://other.example/photos/new.webp"',
        'data-src="' + gallery + 'a.png" data-lazy-src="' + gallery + 'b.png"',
        'data-src="https://cdn.example/other/item.png"',
      ];
      return route.fulfill({
        contentType: "text/html",
        body:
          '<a href="/listing"><img alt="One" src="' +
          gallery +
          'one.webp"></a>' +
          slots
            .map(
              (attrs) =>
                '<a href="/item" style="display:block;width:150px;height:80px"><img alt="Two" src="/pixel" ' +
                attrs +
                "></a>",
            )
            .join(""),
      });
    }
    if (dest.endsWith("wanted.webp")) {
      expect(route.request().headers().referer).toBeUndefined();
    }
    requests.push(dest);
    const size = dest.endsWith("/pixel") ? 1 : 140;
    return route.fulfill({
      headers: { "Access-Control-Allow-Origin": "*" },
      contentType: "image/svg+xml",
      body:
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
        size +
        '" height="' +
        size +
        '"/>',
    });
  });
  await page.goto(url);
  const settle = (mode: string) =>
    page.evaluate(
      `(${settleImages.toString()})(location.href,"${mode}",["https://cdn.example/photos/one.webp","https://cdn.example/photos/wanted.webp","https://other.example/photos/new.webp","https://cdn.example/other/item.png"])`,
    );
  await settle("inspect");
  await settle("retry");
  expect(requests.filter((u) => u.startsWith(gallery))).toEqual([
    gallery + "one.webp",
  ]);
  requests.length = 0;
  // An unrelated decode can stay pending in a background document.
  // It must not consume the time reserved for the permitted gallery.
  await page.evaluate(() => {
    const stalled = document.createElement("img");
    stalled.hidden = true;
    stalled.decode = () => new Promise<void>(() => {});
    document.body.append(stalled);
  });
  expect(await settle("reveal")).toEqual({
    scale: await page.evaluate(() => window.devicePixelRatio),
    total: 8,
    loaded: 3,
    placeholders: 4,
  });
  expect(requests.filter((url) => url !== gallery + "one.webp")).toEqual([
    gallery + "wanted.webp",
  ]);
});

test("corpus keeps readable sized photo names without relaxing links or opaque paths", async ({
  page,
}) => {
  const photo = "K2025_COTTON_EVERYDAY__OCEANBLUE_FRONT_0123_128x128.jpg";
  const opaque = "a".repeat(36);
  const label = "Everyday cotton summer shirt marine blue";
  const directory = label.toLowerCase().replaceAll(" ", "-");
  const asset = "/" + directory + "-new/item.jpg";
  const rejected = [
    "/token/" + photo,
    "/token" + asset,
    "/" + directory + "-signature/item.jpg",
    "/" + directory + "-" + "a".repeat(31) + "/item.jpg",
    "/images/" + directory + "-new.jpg",
    "/" + directory + "-" + opaque + "/item.jpg",
    "/another-long-directory-without-an-image-label/item.jpg",
    "/" + opaque + "/" + photo,
    "/" + photo.replace("COTTON", "SIGNATURE"),
    "/" + photo.replace("FRONT", "SESSION"),
    "/" + photo.replace("FRONT", opaque),
    "/" + photo.replace("FRONT", "%46RONT"),
    "/" + photo.replace("128x128", "original"),
    "/" + opaque + "_128x128.jpg",
    "/11111111-aaaa-4444-8888-eeeeeeeeeeee.png",
  ];
  await page.route("**/*", (route) =>
    route.request().resourceType() === "document"
      ? route.fulfill({
          contentType: "text/html",
          body: `<main><a href="/${photo}">Photo</a><img src="/images/${photo}?sig=private#secret" alt="Cotton"><img src="${asset}?sig=private" alt="${label}"><img src="/${directory}/item.jpg" alt="${label}!">${rejected.map((src) => `<img src="${src}" alt="${label}">`).join("")}</main>`,
        })
      : route.abort(),
  );
  await page.goto(url);
  const result = await read(page);
  if (!("html" in result)) throw new Error(result.error);
  expect(result.html).toContain(`src="https://shop.example/images/${photo}"`);
  expect(result.html).toContain(`src="https://shop.example${asset}"`);
  expect(result.html).toContain(
    `src="https://shop.example/${directory}/item.jpg"`,
  );
  expect(result.html.match(/ src=/gu)).toHaveLength(3);
  expect(result.html).not.toMatch(/href=|private|secret/iu);
});

test("offline links retain readable paths and single numeric variants", async ({
  page,
}) => {
  const slug = "illustrated-12-volume-field-guide";
  const book = "/books/" + slug;
  const paths = [
    book,
    "/books/3-volume-botanical-field-guide-deluxe",
    "/books/everyday-ceramic-kettle-field-set-123",
  ];
  const queries = [
    "?variant=small",
    "?variant=123&token=secret",
    "?variant=1&variant=2",
    "?variant=" + "1".repeat(21),
  ];
  const blocked = [
    "sign-in-" + slug,
    "token-" + slug,
    "illustrated-1234-volume-field-guide",
    "illustrated-12-volume-3-field-guide",
    "b".repeat(32),
  ];
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: [
        ...paths.map((path) => path + "?variant=123#fragment"),
        ...queries.map((q) => book + q),
        ...blocked.map((key) => "/books/" + key),
      ]
        .map((href) => `<a href="${href}">Book</a>`)
        .join(""),
    }),
  );
  await page.goto(url);
  const result = await read(page);
  if ("error" in result) throw new Error(result.error);
  expect(
    [...result.html.matchAll(/href="([^"]+)"/gu)].map((m) => m[1]),
  ).toEqual([
    ...paths.map((path) => "https://shop.example" + path + "?variant=123"),
    ...queries.map(() => "https://shop.example" + book),
  ]);
  expect(corpusPageUrl("https://shop.example" + book)).toBe(
    "https://shop.example" + book,
  );
  expect(
    corpusPageUrl("https://shop.example/books/sign-in-" + slug),
  ).toBeNull();
});
