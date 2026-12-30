import { expect, test } from "@playwright/test";
import { loadLinkedPhotos } from "../src/linked-photos.ts";

const url = "https://shop.example/orders";

test("loads only an unambiguous lazy photo from a known gallery", async ({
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
  // An unrelated decode can stay pending in a background document.
  // It must not consume the time reserved for the permitted gallery.
  await page.evaluate(() => {
    const stalled = document.createElement("img");
    stalled.hidden = true;
    stalled.id = "stalled-decode";
    stalled.dataset.decodeCalls = "0";
    stalled.decode = () => {
      stalled.dataset.decodeCalls = String(
        Number(stalled.dataset.decodeCalls) + 1,
      );
      return new Promise<void>(() => {});
    };
    document.body.append(stalled);
  });
  requests.length = 0;
  await page.evaluate(
    `(${loadLinkedPhotos.toString()})(location.href, ${JSON.stringify([
      gallery + "one.webp",
      gallery + "wanted.webp",
      gallery + "signed.webp?key=secret",
      gallery + "a.png",
      gallery + "b.png",
      "https://other.example/photos/new.webp",
      "https://cdn.example/other/item.png",
    ])})`,
  );
  await expect(page.locator("#stalled-decode")).toHaveAttribute(
    "data-decode-calls",
    "0",
  );
  expect(requests.filter((url) => url !== gallery + "one.webp")).toEqual([
    gallery + "wanted.webp",
  ]);
});
