import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import {
  connect,
  FIRST_ORDER,
  launch,
  LIST_URL,
  ORDER_URL,
  orderList,
  orderPage,
  ORDERS,
  orderUrl,
  passiveClips,
  PNG,
  popupFor,
  quiet,
  visit,
  type Harness,
} from "./harness.ts";

/**
 * Guardrails of the 0.15.0 companion: worker image redirect protection,
 * DOM/JSON-LD/OpenGraph scrubbing, passive fingerprinting, product image
 * ranking, and Cubby-origin bridge pairing/authorization.
 */
const SHOP = "https://shop.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;

const productPage = (extraHead = "", body = "") => `<!doctype html><html><head>
<title>Synthetic Kettle – Example Shop</title>
<meta property="og:type" content="product" />
<meta property="og:title" content="Synthetic Kettle" />
${extraHead}
</head><body>
<h1>Synthetic Kettle</h1>
<p>Price $17.99</p>
${body}
</body></html>`;

const redirect = (harness: Harness, from: string, to: string) =>
  harness.context.route(from, (route) =>
    route.fulfill({ status: 302, headers: { location: to } }),
  );

/** Sends a clip for the tab showing `url`, as the popup's save button does. */
const clipFrom = (options: Page, url: string, destination: string) =>
  options.evaluate(
    async ({ url, destination }) => {
      const [tab] = (await chrome.tabs.query({})).filter(
        (candidate) => candidate.url === url,
      );
      return chrome.runtime.sendMessage({
        type: "clip",
        tabId: tab!.id,
        destination,
      }) as Promise<{ ok: boolean; message?: string }>;
    },
    { url, destination },
  );

const clipBody = (harness: Harness, index = 0) =>
  harness.mock.callsTo("clip")[index]!.body as Record<string, unknown>;

test("worker image fetches drop redirects to denied sites, and Cubby never sees signed image queries", async () => {
  // A plain-http host the worker could reach if it followed redirects blindly;
  // manual redirect validation checks `Location` before following, so the
  // denied target is never requested at all.
  let deniedHits = 0;
  const denied = createServer((_request, response) => {
    deniedHits += 1;
    response.writeHead(200, {
      "content-type": "image/png",
      "access-control-allow-origin": "*",
    });
    response.end(PNG);
  });
  await new Promise<void>((resolve) => denied.listen(0, "127.0.0.1", resolve));
  const deniedUrl = `http://127.0.0.1:${(denied.address() as AddressInfo).port}/img/moved.png`;
  const harness = await launch("consented");
  try {
    await harness.serve(
      PRODUCT_URL,
      productPage(
        `<meta property="og:image" content="${SHOP}/img/moved.png" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Synthetic Kettle","image":"${SHOP}/img/kettle.png?sig=SIGNED-SECRET-1#frag"}</script>`,
      ),
    );
    await harness.context.route(
      /^https:\/\/shop\.example\/img\/kettle\.png/u,
      (route) => route.fulfill({ contentType: "image/png", body: PNG }),
    );
    await redirect(harness, `${SHOP}/img/moved.png`, deniedUrl);
    const options = await connect(harness);
    await visit(harness, PRODUCT_URL);
    expect(await clipFrom(options, PRODUCT_URL, "product")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["candidateImageUrls"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("SIGNED");
    // The signed picture staged; the one that redirected to a denied site
    // was never read.
    expect(harness.mock.callsTo("media-upload")).toHaveLength(1);
    expect(
      (harness.mock.callsTo("media-upload")[0]!.body as { files: unknown[] })
        .files,
    ).toHaveLength(1);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
    // The redirect target was validated before following and never requested.
    expect(deniedHits).toBe(0);
  } finally {
    await harness.cleanup();
    await new Promise((resolve) => denied.close(resolve));
  }
});

test("a recipe with only JSON-LD still sends recipe markup, scrubbed of contact details", async () => {
  const harness = await launch("consented");
  try {
    const recipeUrl = "https://recipes.example/recipe/synthetic-stew";
    await harness.serve(
      recipeUrl,
      `<!doctype html><html><head><title>Synthetic Stew</title>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
{"@type":"WebPage","name":"SECRET-webpage","potentialAction":{"@type":"SearchAction"}},
{"@type":"Recipe","name":"Synthetic Stew","description":"A <b>warm</b> stew.",
 "author":{"@type":"Person","name":"Example Cook","email":"SECRET@example.com","telephone":"555-0100","address":{"@type":"PostalAddress","streetAddress":"SECRET-street"}},
 "publisher":{"@type":"Organization","name":"Example Recipes","telephone":"SECRET-phone","taxID":"SECRET-tax"},
 "recipeIngredient":["2 cups broth","1 synthetic carrot"],
 "recipeInstructions":[{"@type":"HowToSection","name":"Prep","itemListElement":[{"@type":"HowToStep","text":"Chop the carrot."}]},{"@type":"HowToStep","text":"Simmer gently."}],
 "nutrition":{"@type":"NutritionInformation","calories":"120 calories"},
 "comment":"call 4111 1111 1111 1111 or token AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}
]}</script>
</head><body><h1>Synthetic Stew</h1><p>Warm and simple.</p></body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, recipeUrl);
    expect(await clipFrom(options, recipeUrl, "recipe")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    const html = String(body["recipeHtml"]);
    expect(html).toContain('<script type="application/ld+json">');
    expect(html).toContain("<li>Chop the carrot.</li>");
    expect(html).toContain("<li>Simmer gently.</li>");
    expect(html).toContain("<li>2 cups broth</li>");
    expect(html).toContain("A &lt;b&gt;warm&lt;/b&gt; stew.");
    const [graph] = body["jsonLd"] as [{ "@graph": Record<string, unknown>[] }];
    expect(graph["@graph"]).toHaveLength(1);
    expect(graph["@graph"][0]).toMatchObject({
      "@type": "Recipe",
      author: { "@type": "Person", name: "Example Cook" },
      publisher: { "@type": "Organization", name: "Example Recipes" },
      nutrition: { calories: "120 calories" },
    });
    expect(graph["@graph"][0]!["author"]).toEqual({
      "@type": "Person",
      name: "Example Cook",
    });
    const sent = JSON.stringify(body);
    expect(sent).not.toContain("SECRET");
    expect(sent).not.toContain("555-0100");
    expect(sent).not.toContain("4111");
    expect(sent).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  } finally {
    await harness.cleanup();
  }
});

test("tables, JSON-LD and OpenGraph leave out hidden cells, contact fields and tokens", async () => {
  const harness = await launch("consented");
  try {
    const receiptUrl = `${SHOP}/orders/SYN-1001`;
    await harness.serve(
      receiptUrl,
      `<!doctype html><html><head><title>Order SYN-1001</title>
<meta property="og:description" content="Sent to member@example.com" />
<meta property="og:url" content="${receiptUrl}?session=SECRET-session#SECRET-frag" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order","orderNumber":"SYN-1001",
 "customer":{"@type":"Person","name":"Example Member","email":"SECRET@example.com"},
 "billingAddress":{"@type":"PostalAddress","postalCode":"SECRET-zip"},
 "paymentMethodId":"SECRET-pm","accountId":"SECRET-acct",
 "seller":{"@type":"Organization","name":"Example Shop","telephone":"SECRET-phone"},
 "partOfInvoice":{"@type":"Invoice","accountId":"SECRET-invoice"},
 "acceptedOffer":{"@type":"Offer","price":"17.99","priceCurrency":"USD","itemOffered":{"@type":"Product","name":"Synthetic Kettle","gtin13":"0000000000017"}}}</script>
</head><body>
<h1>Order SYN-1001</h1>
<table><caption>Items <span hidden>SECRET-caption</span></caption>
<tr><th>Item</th><th>Price</th></tr>
<tr><td>Synthetic Kettle <span hidden>SECRET-hidden</span><span aria-hidden="true">SECRET-aria</span><span style="display:none">SECRET-css</span><input value="SECRET-input" /><textarea>SECRET-textarea</textarea><select><option>SECRET-option</option></select><span contenteditable>SECRET-editable</span><template>SECRET-template</template><noscript>SECRET-noscript</noscript></td><td>$17.99</td></tr>
</table>
</body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, receiptUrl);
    expect(await clipFrom(options, receiptUrl, "order")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["tables"]).toEqual([
      {
        caption: "Items",
        rows: [
          ["Item", "Price"],
          ["Synthetic Kettle", "$17.99"],
        ],
      },
    ]);
    expect(body["jsonLd"]).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: "SYN-1001",
        seller: { "@type": "Organization", name: "Example Shop" },
        acceptedOffer: {
          "@type": "Offer",
          price: "17.99",
          priceCurrency: "USD",
          itemOffered: {
            "@type": "Product",
            name: "Synthetic Kettle",
            gtin13: "0000000000017",
          },
        },
      },
    ]);
    expect(body["openGraph"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("SECRET");
  } finally {
    await harness.cleanup();
  }
});

test("uploaded text, tables, evidenceDoc and recipeHtml exclude opacity:0 and inert subtrees while keeping display:contents and disclosures", async () => {
  const harness = await launch("consented");
  try {
    const receiptUrl = `${SHOP}/orders/SYN-4004`;
    const recipeUrl = "https://recipes.example/recipe/synthetic-broth";
    await harness.serve(
      receiptUrl,
      `<!doctype html><html><head><title>Order #SYN-4004</title></head><body>
        <main>
          <h1>Order #SYN-4004</h1>
          <div style="opacity:0">PRIVATE_OPACITY_TEXT $98.00</div>
          <div style="opacity:0"><div style="display:contents">PRIVATE_OPACITY_CONTENTS</div></div>
          <div inert>PRIVATE_INERT_TEXT $99.00</div>
          <div inert><div style="display:contents">PRIVATE_INERT_CONTENTS</div></div>
          <div style="visibility:hidden">PRIVATE_VIS_TEXT $97.00</div>
          <div style="content-visibility:hidden">PRIVATE_CV_TEXT</div>
          <div style="display:contents">
            <a href="/products/french-press">Synthetic French Press</a> $34.00
          </div>
          <table>
            <caption>Items <span style="opacity:0">PRIVATE_CAP_OPACITY</span><span inert>PRIVATE_CAP_INERT</span></caption>
            <tr><th>Item</th><th>Price</th></tr>
            <tr>
              <td><span style="display:contents">Synthetic Kettle</span><span style="opacity:0"> PRIVATE_CELL_OPACITY</span><span inert> PRIVATE_CELL_INERT</span><span style="visibility:hidden"> PRIVATE_CELL_VIS</span></td>
              <td style="opacity:0">PRIVATE_TD_OPACITY</td>
              <td inert>PRIVATE_TD_INERT</td>
              <td>$17.99</td>
            </tr>
            <tr style="opacity:0"><td>PRIVATE_ROW_OPACITY</td><td>$93.00</td></tr>
            <tr inert><td>PRIVATE_ROW_INERT</td><td>$94.00</td></tr>
            <tr style="visibility:hidden"><td>PRIVATE_ROW_VIS</td><td>$95.00</td></tr>
            <tr style="visibility:collapse"><td>PRIVATE_ROW_COLLAPSE</td><td>$96.00</td></tr>
          </table>
          <table style="opacity:0"><tr><td>PRIVATE_TABLE_OPACITY</td><td>$91.00</td></tr></table>
          <table inert><tr><td>PRIVATE_TABLE_INERT</td><td>$92.00</td></tr></table>
          <div role="table" style="display:grid;grid-template-columns:1fr auto">
            <div role="row" style="display:contents">
              <div role="cell">Synthetic Grinder</div>
              <div role="cell">$45.00</div>
            </div>
            <div role="row" style="display:contents" inert>
              <div role="cell">PRIVATE_GRID_INERT</div>
              <div role="cell">$88.00</div>
            </div>
            <div role="row" style="display:contents;visibility:hidden">
              <div role="cell">PRIVATE_GRID_VIS</div>
              <div role="cell">$89.00</div>
            </div>
          </div>
          <details>
            <summary>Shipment two</summary>
            <div style="display:contents">
              <a href="/products/bamboo-whisk">Synthetic Whisk</a> $11.00
            </div>
          </details>
          <button aria-expanded="false" aria-controls="disclosed-panel">More items</button>
          <div id="disclosed-panel" style="display:none">
            <div>
              <a href="/products/cedar-tray">Synthetic Tray</a>
              <span>$14.00</span>
              <span style="opacity:0">PRIVATE_DISCLOSED_OPACITY</span>
              <span inert>PRIVATE_DISCLOSED_INERT</span>
            </div>
          </div>
          <p>Order Total: $121.99</p>
        </main>
      </body></html>`,
    );
    await harness.serve(
      recipeUrl,
      `<!doctype html><html><head><title>Synthetic Broth</title></head><body>
        <main>
          <div class="recipe-card" style="opacity:0">PRIVATE_HIDDEN_RECIPE_CARD</div>
          <article class="wprm-recipe-container">
            <h2>Synthetic Broth</h2>
            <div style="display:contents">
              <ul><li>2 cups water</li><li>1 tsp salt</li></ul>
            </div>
            <ol><li>Simmer gently.</li></ol>
            <p style="opacity:0">PRIVATE_RECIPE_OPACITY</p>
            <div inert>PRIVATE_RECIPE_INERT</div>
            <p style="visibility:hidden">PRIVATE_RECIPE_VIS</p>
            <p style="display:none">PRIVATE_RECIPE_DISPLAY</p>
            <p style="content-visibility:hidden">PRIVATE_RECIPE_CV</p>
          </article>
        </main>
      </body></html>`,
    );

    const options = await connect(harness);
    await visit(harness, receiptUrl);
    expect(await clipFrom(options, receiptUrl, "order")).toMatchObject({
      ok: true,
    });
    await visit(harness, recipeUrl);
    expect(await clipFrom(options, recipeUrl, "recipe")).toMatchObject({
      ok: true,
    });

    const clips = harness.mock.callsTo("clip");
    expect(JSON.stringify(clips)).not.toContain("PRIVATE_");

    const orderBody = clips.find((call) => {
      const body = call.body as Record<string, unknown>;
      return body["pageUrl"] === receiptUrl && body["trigger"] === "manual";
    })!.body as Record<string, unknown>;
    const orderText = String(orderBody["compactText"] ?? "");
    expect(orderText).toContain("Synthetic French Press");
    expect(orderText).toContain("Synthetic Kettle");
    expect(orderText).toContain("Synthetic Grinder");
    expect(orderText).toContain("Shipment two");
    expect(orderText).not.toContain("Synthetic Whisk");
    expect(orderText).not.toContain("Synthetic Tray");
    expect(orderBody["tables"]).toEqual([
      {
        caption: "Items",
        rows: [
          ["Item", "Price"],
          ["Synthetic Kettle", "$17.99"],
        ],
      },
      {
        rows: [["Synthetic Grinder", "$45.00"]],
      },
    ]);
    const doc = orderBody["evidenceDoc"] as {
      blocks: { text: string; collapsed?: boolean }[];
      links: { href: string }[];
    };
    expect(
      doc.blocks.some(
        (block) =>
          block.text.includes("Synthetic French Press") && !block.collapsed,
      ),
    ).toBe(true);
    expect(
      doc.blocks.some(
        (block) => block.text.includes("Synthetic Grinder") && !block.collapsed,
      ),
    ).toBe(true);
    expect(
      doc.blocks.some(
        (block) =>
          block.text.includes("Synthetic Whisk") && block.collapsed === true,
      ),
    ).toBe(true);
    expect(
      doc.blocks.some(
        (block) =>
          block.text.includes("Synthetic Tray") && block.collapsed === true,
      ),
    ).toBe(true);
    expect(doc.links.map((link) => link.href)).toEqual([
      `${SHOP}/products/french-press`,
      `${SHOP}/products/bamboo-whisk`,
      `${SHOP}/products/cedar-tray`,
    ]);

    const recipeBody = clips.find((call) => {
      const body = call.body as Record<string, unknown>;
      return body["pageUrl"] === recipeUrl && body["trigger"] === "manual";
    })!.body as Record<string, unknown>;
    const recipeHtml = String(recipeBody["recipeHtml"] ?? "");
    const recipeText = String(recipeBody["compactText"] ?? "");
    expect(recipeHtml).toContain("2 cups water");
    expect(recipeHtml).toContain("Simmer gently.");
    expect(recipeText).toContain("2 cups water");
    expect(recipeText).toContain("Simmer gently.");
  } finally {
    await harness.cleanup();
  }
});

test("a card receipt keeps its payment method and total while loyalty, private objects, query strings and hidden link text stay out", async () => {
  const harness = await launch("consented");
  try {
    const receiptUrl = `${SHOP}/orders/SYN-2002`;
    const workerImages: string[] = [];
    await harness.context.route(/^https:\/\/shop\.example\/img\//u, (route) => {
      if (route.request().serviceWorker())
        workerImages.push(route.request().url());
      return route.fulfill({ contentType: "image/png", body: PNG });
    });
    await harness.serve(
      receiptUrl,
      `<!doctype html><html><head><title>Order SYN-2002</title>
<meta property="og:url" content="${receiptUrl}?id=SECRET-og-id&session=SECRET-session#SECRET-frag" />
<meta property="og:image" content="${SHOP}/img/og.png?id=SIGNED-og&sig=SIGNED-og-sig" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order",
 "orderNumber":"SYN-2002","orderDate":"2026-01-15","orderStatus":"https://schema.org/OrderDelivered",
 "price":"26.47","priceCurrency":"USD","discount":"2.00","discountCurrency":"USD",
 "paymentMethod":"http://purl.org/goodrelations/v1#VISA",
 "totalPaymentDue":{"@type":"PriceSpecification","price":"26.47","priceCurrency":"USD"},
 "paymentMethodId":"SECRET-pm","accountId":"SECRET-acct",
 "customer":{"@type":"Person","name":"SECRET-customer"},
 "billingAddress":{"@type":"PostalAddress","streetAddress":"SECRET-street"},
 "programMembershipUsed":{"@type":"ProgramMembership","membershipNumber":"SECRET-loyalty"},
 "loyaltyNumber":"SECRET-loyalty-number",
 "privateNotes":{"note":"SECRET-untyped"},
 "seller":{"name":"Example Shop","email":"SECRET@example.com","extra":{"code":"SECRET-nested"}},
 "merchant":{"@type":"Organization","name":"Example Shop","url":"${SHOP}/?ref=SECRET-ref","logo":"img/logo.png?sig=SIGNED-logo"},
 "orderedItem":[{"@type":"OrderItem","orderQuantity":1,"giftMessage":{"text":"SECRET-gift"},
   "orderedItem":{"@type":"Product","name":"Synthetic Kettle","sku":"SYN-KTL-1",
     "image":"${SHOP}/img/kettle.png?X-Amz-Signature=SIGNED-ld#SECRET-frag"}}],
 "partOfInvoice":{"@type":"Invoice","totalPaymentDue":{"@type":"MonetaryAmount","value":26.47,"currency":"USD"},
   "accountId":"SECRET-invoice","customer":{"@type":"Person","name":"SECRET-invoice-customer"}},
 "url":"${receiptUrl}?session=SECRET-session#SECRET-frag"}</script>
</head><body>
<h1>Order SYN-2002</h1>
<p>Total $26.47</p>
<a href="/products/synthetic-kettle">Synthetic Kettle<span hidden> SECRET-hidden-link</span><span aria-hidden="true"> SECRET-aria-link</span><input value="SECRET-input-link" /></a>
</body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, receiptUrl);
    expect(await clipFrom(options, receiptUrl, "order")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["jsonLd"]).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: "SYN-2002",
        orderDate: "2026-01-15",
        orderStatus: "https://schema.org/OrderDelivered",
        price: "26.47",
        priceCurrency: "USD",
        discount: "2.00",
        discountCurrency: "USD",
        paymentMethod: "http://purl.org/goodrelations/v1#VISA",
        totalPaymentDue: {
          "@type": "PriceSpecification",
          price: "26.47",
          priceCurrency: "USD",
        },
        seller: { name: "Example Shop" },
        merchant: {
          "@type": "Organization",
          name: "Example Shop",
          url: `${SHOP}/`,
          logo: `${SHOP}/orders/img/logo.png`,
        },
        orderedItem: [
          {
            "@type": "OrderItem",
            orderQuantity: 1,
            orderedItem: {
              "@type": "Product",
              name: "Synthetic Kettle",
              sku: "SYN-KTL-1",
              image: `${SHOP}/img/kettle.png`,
            },
          },
        ],
        partOfInvoice: {
          "@type": "Invoice",
          totalPaymentDue: {
            "@type": "MonetaryAmount",
            value: 26.47,
            currency: "USD",
          },
        },
        url: receiptUrl,
      },
    ]);
    expect(body["openGraph"]).toBeUndefined();
    expect(body["links"]).toBeUndefined();
    expect(body["candidateImageUrls"]).toBeUndefined();
    const sent = JSON.stringify(body);
    expect(sent).not.toContain("SECRET");
    expect(sent).not.toContain("SIGNED");
    // The worker still fetched the signed picture to stage its bytes.
    expect(workerImages).toEqual([
      `${SHOP}/img/og.png?id=SIGNED-og&sig=SIGNED-og-sig`,
    ]);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

/** What the worker detects on the tab showing `url`. */
const detectOn = (options: Page, url: string) =>
  options.evaluate(async (url) => {
    const [tab] = (await chrome.tabs.query({})).filter(
      (candidate) => candidate.url === url,
    );
    return chrome.runtime.sendMessage({
      type: "detect",
      tabId: tab!.id,
    }) as Promise<{ kind: string; orderId: string | null } | null>;
  }, url);

test("a single-card order list is a list, never a passively captured order", async () => {
  const harness = await launch("consented");
  try {
    // One card on /orders, with its own total and a link to its detail page.
    await harness.serve(
      LIST_URL,
      (await orderList([FIRST_ORDER])).replace(
        "<p>Delivered January 15, 2026 · $40.10</p>",
        "<p>Delivered January 15, 2026</p><p>Order total $40.10</p>",
      ),
    );
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    await expect
      .poll(async () => (await detectOn(options, LIST_URL))?.kind)
      .toBe("order_list");
    expect((await detectOn(options, LIST_URL))?.orderId).toBeNull();
    // Past the settle delay and its one retry.
    await quiet(3_500);
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("the passive fingerprint tells stores apart and changes when a refund appears", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const otherStore = `https://store2.example/orders/${ORDERS[FIRST_ORDER]}`;
    await harness.serve(otherStore, await orderPage(FIRST_ORDER));
    await connect(harness);
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => passiveClips(harness).length).toBe(1);
    // The same order number and lines on another store is another receipt.
    await visit(harness, otherStore);
    await expect.poll(() => passiveClips(harness).length).toBe(2);
    const [first, other] = passiveClips(harness);
    expect(other!.pageUrl).toBe(otherStore);
    expect(other!.receiptFingerprint).not.toBe(first!.receiptFingerprint);

    // The store issues a refund: the revisit is a new receipt, sent again.
    await harness.serve(
      orderUrl(FIRST_ORDER),
      (await orderPage(FIRST_ORDER)).replace(
        "<p>Confirmed January 15, 2026</p>",
        "<p>Confirmed January 15, 2026</p><p>Refunded $8.50 on January 20, 2026</p>",
      ),
    );
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => passiveClips(harness).length).toBe(3);
    const refunded = passiveClips(harness)[2]!;
    expect(refunded.orderId).toBe(FIRST_ORDER);
    expect(refunded.receiptFingerprint).not.toBe(first!.receiptFingerprint);
    expect(refunded.receiptFingerprint).not.toBe(other!.receiptFingerprint);
  } finally {
    await harness.cleanup();
  }
});

test("tracking parameters are stripped while allowlisted order parameters stay", async () => {
  const harness = await launch("consented");
  try {
    const page = `${SHOP}/pages/receipt?orderId=SYN-1001&utm_source=mail&token=abcdefghijklmnopqrstuvwxyz123456`;
    await harness.serve(
      /\/pages\/receipt\?/u,
      `<!doctype html><title>Receipt SYN-1001</title><h1>Your receipt</h1><p>Thanks for shopping.</p>`,
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(await clipFrom(options, page, "auto")).toMatchObject({ ok: true });
    const body = clipBody(harness);
    expect(String(body["title"])).toBe("Receipt SYN-1001");
    const sentUrl = new URL(String(body["pageUrl"]));
    expect(sentUrl.searchParams.get("orderId")).toBe("SYN-1001");
    expect(sentUrl.searchParams.has("utm_source")).toBe(false);
    expect(sentUrl.searchParams.has("token")).toBe(false);
  } finally {
    await harness.cleanup();
  }
});

test("a receipt held for review with no Purchase links nowhere and is never saved again", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.contexts.set(ORDER_URL, {
      orderStatus: "held",
      purchase: null,
    });
    const options = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(options, order);
    await expect(options.locator("#answer")).toContainText(
      "This receipt needs a check",
    );
    // No page in Cubby shows it yet.
    await expect(options.locator("#answer").getByRole("link")).toHaveCount(0);
    await expect(options.locator("#clip-save")).toBeHidden();
    await expect(
      options.getByRole("button", { name: "Save order" }),
    ).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

/** Minimal valid solid-color RGBA PNG with arbitrary dimensions for layout tests. */
function makePng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    let crc = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++)
      crc = crcTable[(crc ^ out[i]!) & 0xff]! ^ (crc >>> 8);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = 80;
    row[1 + x * 4 + 1] = 140;
    row[1 + x * 4 + 2] = 100;
    row[1 + x * 4 + 3] = 255;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("product image selection prefers the hero photo over banners, logos and ads and stages one cover", async () => {
  const harness = await launch("consented");
  try {
    const heroUrl = `${SHOP}/img/kettle-hero.png`;
    const bannerAdUrl = `${SHOP}/img/other-brand-banner.png`;
    const logoUrl = `${SHOP}/img/store-logo.png`;
    const svgUrl = `${SHOP}/img/assistant.svg`;
    const relatedUrl = `${SHOP}/img/related-item.png`;
    const heroPng = makePng(600, 600);
    const bannerPng = makePng(1600, 820);
    const logoPng = makePng(2000, 220);
    const relatedPng = makePng(480, 480);
    const svgBody = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><rect width="800" height="800" fill="#222"/></svg>`;

    const workerFetched: string[] = [];
    await harness.context.route(`${SHOP}/img/**`, async (route) => {
      const url = route.request().url();
      if (route.request().serviceWorker()) workerFetched.push(url);
      if (url === heroUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: heroPng,
        });
      if (url === bannerAdUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: bannerPng,
        });
      if (url === logoUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: logoPng,
        });
      if (url === relatedUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: relatedPng,
        });
      if (url === svgUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: svgBody,
        });
      return route.fulfill({ status: 404 });
    });

    await harness.serve(
      PRODUCT_URL,
      productPage(
        "",
        `
        <div id="recent-strip">
          <h2>Recently viewed</h2>
        </div>
        <div id="delivery-badge">
          <img src="${logoUrl}" alt="Example Market" style="width:124px;height:13px;" />
        </div>
        <div id="assistant-icon">
          <img src="${svgUrl}" alt="Shop Assistant" style="width:24px;height:24px;" />
        </div>
        <main data-ad="false">
          <div class="product-carousel">
            <a href="https://cdn.example/kettle-hero-full.jpg">
              <img src="${heroUrl}" alt="Synthetic Kettle stainless steel pour-over" style="width:500px;height:500px;" />
            </a>
          </div>
        </main>
        <section>
          <h2>Sponsored products related to this item</h2>
          <a href="/products/other-mug">
            <img src="${relatedUrl}" alt="Synthetic Kettle companion mug" style="width:200px;height:200px;" />
          </a>
        </section>
        <div style="margin-top:3600px;">
          <a href="/products/other-brand-promo">
            <img src="${bannerAdUrl}" alt="Other Brand Snacks" style="width:387px;height:202px;" />
          </a>
        </div>
        `,
      ),
    );

    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await options.getByRole("button", { name: "Save product" }).click();
    await expect(options.locator("#answer-note")).toContainText(
      "Saved product",
    );

    const body = clipBody(harness);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
    expect(workerFetched).toEqual([heroUrl]);
    expect(workerFetched).not.toContain(logoUrl);
    expect(workerFetched).not.toContain(svgUrl);
    expect(workerFetched).not.toContain(relatedUrl);
  } finally {
    await harness.cleanup();
  }
});

test("listing URLs without structured metadata detect as products cleanly and known recipes show Cubby memory", async () => {
  const harness = await launch("consented");
  try {
    const dpUrl = `${SHOP}/dp/B0SYNTEST1`;
    await harness.serve(
      dpUrl,
      `<!doctype html><html><head><title>Synthetic Mug</title></head><body>
      <main><h1>Synthetic Mug</h1><p>$14.50</p><button type="button">Add to Cart</button></main>
      </body></html>`,
    );
    const articleUrl = `${SHOP}/p/budget-guide`;
    await harness.serve(
      articleUrl,
      `<!doctype html><html><head><title>Budget Guide</title></head><body>
      <main><h1>Budget Guide</h1><p>This recipe costs about $20 for four servings.</p></main>
      </body></html>`,
    );
    const recipeUrl = `${SHOP}/recipes/synthetic-cookies`;
    await harness.serve(
      recipeUrl,
      `<!doctype html><html><head><title>Synthetic Cookies</title>
      <meta property="og:image" content="${SHOP}/img/cookies.png" />
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Recipe","name":"Synthetic Cookies","recipeIngredient":["1 cup flour"],"recipeInstructions":["Bake"]}</script>
      </head><body><h1>Synthetic Cookies</h1></body></html>`,
    );
    harness.mock.contexts.set(recipeUrl, {
      recipe: {
        shortcode: "RCP-SYN42",
        title: "Synthetic Cookies",
        servings: 12,
        cookCount: 2,
        lastCookedAt: "2026-11-10",
        hasCover: false,
      },
    });

    const options = await connect(harness);
    const dpTab = await visit(harness, dpUrl);
    await popupFor(options, dpTab);
    await expect(options.locator("#clip-save")).toHaveText("Save product");
    // Unrelated hosts never mint global ASINs client-side.
    const dpContext = harness.mock
      .callsTo("context")
      .find((call) => (call.body as { url?: string }).url === dpUrl);
    expect(
      (dpContext?.body as { identifiers?: unknown[] })?.identifiers ?? [],
    ).toEqual([]);

    // Articles under /p/ mentioning a price stay Page, never Product.
    const articleTab = await visit(harness, articleUrl);
    await popupFor(options, articleTab);
    await expect(options.locator("#more")).toContainText("Save this page");
    await expect(options.locator("#clip-save")).toBeHidden();

    // Multi-buybox product pages (one-time + subscribe + buy now + comparison
    // card) still detect as Product, while foreign-card collection grids stay Page.
    const multiBuyUrl = `${SHOP}/dp/B0SYNTEST2`;
    await harness.serve(
      multiBuyUrl,
      `<!doctype html><html><head><title>Synthetic Popcorn</title></head><body>
      <main><h1>Synthetic Popcorn</h1>
      <div class="buybox">
        <button type="button">Add to Cart</button>
        <button type="button">Buy Now</button>
        <button type="button">Add to Cart</button>
      </div>
      <ul>
        <li><a href="${SHOP}/dp/B0OTHER1">Other Snack</a><button type="button">Add to Cart</button></li>
        <li><a href="${SHOP}/dp/B0OTHER2">Another Snack</a><button type="button">Add to Cart</button></li>
      </ul></main></body></html>`,
    );
    const multiBuyTab = await visit(harness, multiBuyUrl);
    await popupFor(options, multiBuyTab);
    await expect(options.locator("#clip-save")).toHaveText("Save product");

    const gridUrl = `${SHOP}/products/snacks`;
    await harness.serve(
      gridUrl,
      `<!doctype html><html><head><title>Snacks</title></head><body>
      <main><h1>Snacks</h1><div class="grid">
        <div><a href="${SHOP}/products/item-1">Item 1</a><button type="button">Add to Cart</button></div>
        <div><a href="${SHOP}/products/item-2">Item 2</a><button type="button">Add to Cart</button></div>
        <div><a href="${SHOP}/products/item-3">Item 3</a><button type="button">Add to Cart</button></div>
      </div></main></body></html>`,
    );
    const gridTab = await visit(harness, gridUrl);
    await popupFor(options, gridTab);
    await expect(options.locator("#more")).toContainText("Save this page");
    await expect(options.locator("#clip-save")).toBeHidden();

    const unlinkedGridUrl = `${SHOP}/products/unlinked-snacks`;
    await harness.serve(
      unlinkedGridUrl,
      `<!doctype html><html><head><title>Snacks</title></head><body>
      <main><h1>Snacks</h1><div class="grid">
        <div><h3>Item 1</h3><button type="button">Add to Cart</button></div>
        <div><h3>Item 2</h3><button type="button">Add to Cart</button></div>
        <div><h3>Item 3</h3><button type="button">Buy Now</button></div>
      </div></main></body></html>`,
    );
    const unlinkedGridTab = await visit(harness, unlinkedGridUrl);
    await popupFor(options, unlinkedGridTab);
    await expect(options.locator("#more")).toContainText("Save this page");
    await expect(options.locator("#clip-save")).toBeHidden();

    // 404 error pages are refused instead of creating bogus Products.
    const notFoundUrl = `${SHOP}/missing-page`;
    await harness.serve(
      notFoundUrl,
      `<!doctype html><html><head><title>404</title></head><body><h1>404 Not Found</h1></body></html>`,
    );
    await visit(harness, notFoundUrl);
    const clipsBefore404 = harness.mock.clips.length;
    expect(await clipFrom(options, notFoundUrl, "auto")).toMatchObject({
      ok: false,
      message: expect.stringMatching(/error or 404/i),
    });
    expect(harness.mock.clips.length).toBe(clipsBefore404);

    // destination: "auto" refuses generic non-product homepages without posting.
    const homeUrl = `${SHOP}/`;
    await harness.serve(
      homeUrl,
      `<!doctype html><html><head><title>Synthetic Marketplace</title></head><body><h1>Welcome to Synthetic Marketplace</h1></body></html>`,
    );
    await visit(harness, homeUrl);
    const autoHome = await clipFrom(options, homeUrl, "auto");
    expect(autoHome).toMatchObject({
      ok: false,
      message: expect.stringMatching(/doesn’t look like/i),
    });
    expect(harness.mock.clips.length).toBe(clipsBefore404);

    // Known recipes say so and offer only the photo Cubby is missing.
    const recipeTab = await visit(harness, recipeUrl);
    await popupFor(options, recipeTab);
    await expect(options.locator("#answer")).toContainText(
      "This recipe is in Cubby",
    );
    await expect(
      options.getByRole("link", { name: "Open in Cubby" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/RCP-SYN42`);
    await expect(options.locator("#answer")).toContainText("Synthetic Cookies");
    await expect(options.locator("#answer")).toContainText("Cooked 2 times");
    await expect(
      options.getByRole("button", { name: "Add photo" }),
    ).toBeVisible();
    await expect(options.locator("#clip-save")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("Cubby-origin bridge survives reinjection and reports session changes", async () => {
  const harness = await launch("consented");
  try {
    const cubbyPage = await harness.context.newPage();
    await cubbyPage.goto(harness.mock.origin + "/settings", {
      waitUntil: "domcontentloaded",
    });
    const html = cubbyPage.locator("html");
    await expect(html).toHaveAttribute("data-cubby-capture-version", "2.72.0");

    // Startup can inject the bridge again after the manifest script ran.
    await harness.worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
      await chrome.scripting.executeScript({
        target: { tabId: tab!.id! },
        files: ["cubby-bridge.js"],
      });
    }, cubbyPage.url());
    expect(await html.getAttribute("data-cubby-capture-version")).toBe(
      "2.72.0",
    );
    expect(await html.getAttribute("data-cubby-capture-bridge-protocol")).toBe(
      "2",
    );

    const bridgeCall = (
      command: string,
      payload: Record<string, unknown> = {},
    ) =>
      cubbyPage.evaluate(
        ({ cmd, data }) =>
          new Promise<Record<string, unknown>>((resolve) => {
            const requestId = `req-${Date.now()}-${Math.random()}`;
            const onMessage = (event: MessageEvent) => {
              const msg = event.data as Record<string, unknown> | null;
              if (
                event.source === window &&
                msg?.["channel"] === "cubby-capture-bridge" &&
                msg?.["direction"] === "ext-to-web" &&
                msg?.["requestId"] === requestId
              ) {
                window.removeEventListener("message", onMessage);
                resolve(msg);
              }
            };
            window.addEventListener("message", onMessage);
            window.postMessage(
              {
                channel: "cubby-capture-bridge",
                direction: "web-to-ext",
                requestId,
                command: cmd,
                payload: data,
              },
              window.location.origin,
            );
          }),
        { cmd: command, data: payload },
      );

    const before = await bridgeCall("ping");
    expect(before).toMatchObject({
      ok: true,
      data: { installed: true, version: "2.72.0", connected: false },
    });

    // Signing into Cubby and pointing the dev build at this server connects
    // automatically via session cookies with zero connection codes.
    await connect(harness);

    const after = await bridgeCall("ping");
    expect(after).toMatchObject({
      ok: true,
      data: { installed: true, connected: true, origin: harness.mock.origin },
    });

    // Malformed expectedOrderId is rejected rather than running unbound.
    const badOrderId = await bridgeCall("captureUrl", {
      url: "https://shop.example/orders/1",
      destination: "order",
      expectedOrderId: null,
    });
    expect(badOrderId).toMatchObject({
      ok: false,
      error: "Invalid expectedOrderId.",
    });

    // Local-only inspection commands are refused from web pages.
    expect(await bridgeCall("inspectChecks")).toMatchObject({
      ok: false,
      error: "Not permitted from web pages.",
    });
  } finally {
    await harness.cleanup();
  }
});

test("webmail inbox with order id + unrelated price triggers zero passive uploads, and a known product offers nothing to save", async () => {
  const harness = await launch("consented");
  try {
    const inboxUrl = `${SHOP}/mail/u/0/inbox`;
    await harness.serve(
      inboxUrl,
      `<!doctype html><html><head><title>Inbox - member@example.com</title></head><body>
        <main role="main">
          <div role="grid">
            <div role="row"><span>Store Dispatch</span><span>Order #SYN-99210 shipped</span></div>
            <div role="row"><span>Promo Alert</span><span>Weekend savings $24.99</span></div>
            <div role="row"><span>Newsletter</span><span>Weekly notes</span></div>
            <div role="row"><span>Calendar</span><span>Meeting reminder</span></div>
            <div role="row"><span>Receipts</span><span>Monthly summary</span></div>
          </div>
        </main>
      </body></html>`,
    );
    const productUrl = `${SHOP}/products/synthetic-sensor`;
    const thumbUrl = `${SHOP}/img/sensor.png`;
    await harness.context.route(thumbUrl, (route) =>
      route.fulfill({ contentType: "image/png", body: makePng(300, 300) }),
    );
    await harness.serve(
      productUrl,
      `<!doctype html><html><head>
        <title>Synthetic Temp Sensor</title>
        <meta property="og:type" content="product" />
        <meta property="og:image" content="${thumbUrl}" />
        <meta property="product:price:amount" content="24.99" />
      </head><body>
        <main><h1>Synthetic Temp Sensor</h1><p>$24.99</p><button type="button">Add to cart</button></main>
      </body></html>`,
    );
    harness.mock.contexts.set(productUrl, {
      product: {
        shortcode: "PRD-SYN55",
        name: "Synthetic Temp Sensor",
        purchaseCount: 1,
        lastPurchasedAt: "2026-11-18",
        hasCover: true,
      },
    });

    const options = await connect(harness);
    await visit(harness, inboxUrl);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);
    expect(harness.mock.callsTo("media-upload")).toHaveLength(0);

    const productTab = await visit(harness, productUrl);
    await popupFor(options, productTab);
    await expect(options.locator("#answer")).toContainText(
      "This product is in Cubby",
    );
    await expect(options.locator("#answer")).toContainText("Bought once");
    await expect(options.locator("#clip-save")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("product capture keeps printed nutrition and ingredient evidence without account fields", async () => {
  const harness = await launch("consented");
  try {
    const listing = {
      "@type": "Product",
      name: "Synthetic flakes",
      gtin12: "012345678905",
      ingredients: "Oats, salt",
      weight: "350 g",
      nutrition: {
        servingSize: "35 g",
        calories: "120 kcal",
        proteinContent: "4 g",
      },
    };
    await harness.serve(
      PRODUCT_URL,
      productPage(
        `<script type="application/ld+json">${JSON.stringify({ ...listing, customer: "SECRET-CUSTOMER" })}</script>`,
      ),
    );
    const options = await connect(harness);
    await visit(harness, PRODUCT_URL);
    expect(await clipFrom(options, PRODUCT_URL, "product")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["labelEvidenceComplete"]).toBe(true);
    expect(body["jsonLd"]).toEqual([listing]);
    expect(JSON.stringify(body)).not.toContain("SECRET-CUSTOMER");
  } finally {
    await harness.cleanup();
  }
});

test("a clipped product graph cannot prove a label or upload contact details as ingredients", async () => {
  const harness = await launch("consented");
  try {
    const listing = {
      "@type": "Product",
      name: "Synthetic flakes",
      gtin12: "012345678905",
      ingredients: "Oats, member@example.test",
      nutrition: { servingSize: "35 g", calories: "120 kcal" },
    };
    const scripts = Array.from(
      { length: 11 },
      () =>
        `<script type="application/ld+json">${JSON.stringify(listing)}</script>`,
    ).join("");
    await harness.serve(PRODUCT_URL, productPage(scripts));
    const options = await connect(harness);
    await visit(harness, PRODUCT_URL);
    expect(await clipFrom(options, PRODUCT_URL, "product")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["labelEvidenceComplete"]).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("member@example.test");
  } finally {
    await harness.cleanup();
  }
});
