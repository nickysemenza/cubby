// Fully decoded opaque PNG: live image transport must not depend on a header-only fixture.
export const INLINE_EMAIL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAtUlEQVR42u3bsRHDMAzAQDvnSTJOhkrhoTxOVpF3cIovCPTiQTi23NdaaxvMSwtoCqAFNAXQApoCaAFNAbSApgBaQFMALaApgBbQHP8OeJ8f/Yft970evx2/AQXQApoCaAFNAbSApgBaQFMALaApgBbQFEALaAqgBTQF0AKaAmgBTQG0gKYAWkBTAC2gKYAW0BRAC2jGB9g7mBhOAbSApgBaQFMALaApgBbQFEALaAqgBTTjA9xg9gt51WLnMQAAAABJRU5ErkJggg==";

import type { WCompactEmail } from "@cubby/recipebridge/html";
import forwarded from "cubby/recipe-fixtures/email/forwarded.html?raw";
import imageOnlyReceipt from "cubby/recipe-fixtures/email/image-only-receipt.html?raw";
import jsonLdOrder from "cubby/recipe-fixtures/email/json-ld-order.html?raw";
import newsletter from "cubby/recipe-fixtures/email/newsletter.html?raw";
import orderTable from "cubby/recipe-fixtures/email/order-table.html?raw";

/** The synthetic Email HTML recipebridge's own tests read. */
export const EMAIL_HTML_FIXTURES = {
  forwarded,
  imageOnlyReceipt,
  jsonLdOrder,
  newsletter,
  orderTable,
};

/**
 * What `compact_email_html` returns for each fixture, reduced to values that
 * change with any divergence: Node and workerd must both produce exactly this.
 */
export const EMAIL_FIXTURE_SUMMARY = {
  forwarded: {
    bytes: 920,
    cues: ["$41.10", "$78.90", "$120.00", "INV-20931", "invoice", "amount due"],
    imageRows: [],
    readableChars: 289,
    truncated: false,
  },
  imageOnlyReceipt: {
    bytes: 828,
    imageRows: [
      "View this email in your browser © 2026 Example Store. Unsubscribe",
    ],
    cues: [] as string[],
    readableChars: 0,
    truncated: false,
  },
  jsonLdOrder: {
    bytes: 846,
    cues: [] as string[],
    imageRows: [],
    readableChars: 43,
    truncated: false,
  },
  newsletter: {
    bytes: 1616,
    cues: [] as string[],
    imageRows: [],
    readableChars: 301,
    truncated: false,
  },
  orderTable: {
    bytes: 1681,
    imageRows: ["My account"],
    cues: [
      "$24.00",
      "$18.50",
      "$7.25",
      "$49.75",
      "$54.20",
      "SYN-40217",
      "order total",
      "subtotal",
    ],
    readableChars: 202,
    truncated: false,
  },
};

export const summarizeEmailFixtures = (
  compact: (html: string) => WCompactEmail,
) =>
  Object.fromEntries(
    Object.entries(EMAIL_HTML_FIXTURES).map(([name, html]) => {
      const email = compact(html);
      return [
        name,
        {
          bytes: new TextEncoder().encode(JSON.stringify(email)).byteLength,
          cues: email.cues,
          imageRows: email.images.flatMap((image) => image.row_text ?? []),
          readableChars: email.readable_chars,
          truncated: email.truncated,
        },
      ];
    }),
  );
