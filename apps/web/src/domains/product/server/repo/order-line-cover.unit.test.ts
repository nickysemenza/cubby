import { parseEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  orderLineCoverCode,
  orderLineCoverUrl,
  parseOrderLineCoverCode,
  planOrderLineCovers,
  type OrderLineCoverBinding,
} from "./order-line-cover";

const OBS_A = "00000000-0000-4000-8000-00000000000a";
const OBS_B = "00000000-0000-4000-8000-00000000000b";
const PRODUCT_1 = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000001",
);
const PRODUCT_2 = parseEntityId(
  "product",
  "00000000-0000-4000-8000-000000000002",
);
const EXPENSE = parseEntityId(
  "expense",
  "00000000-0000-4000-8000-0000000000e1",
);

const binding = (
  overrides: Partial<OrderLineCoverBinding>,
): OrderLineCoverBinding => ({
  observationId: OBS_A,
  lineKey: "abc:0",
  expenseId: EXPENSE,
  productId: PRODUCT_1,
  sourceKind: "vendor_export",
  imageUrl: "https://img.example.test/mug.jpg",
  identifiers: [],
  ...overrides,
});

describe("order-line cover codes", () => {
  it("round-trips the observation and a stable line key that contains colons", () => {
    const code = orderLineCoverCode(OBS_A, "f00d:1");
    expect(parseOrderLineCoverCode(code)).toEqual({
      observationId: OBS_A,
      lineKey: "f00d:1",
    });
    expect(parseOrderLineCoverCode("012345678905")).toBeNull();
  });
});

describe("orderLineCoverUrl", () => {
  it("admits only public https capture images and Shopify CDN Shop images", () => {
    expect(
      orderLineCoverUrl("vendor_export", "https://img.example.test/a.jpg"),
    ).toBe("https://img.example.test/a.jpg");
    expect(
      orderLineCoverUrl("vendor_export", "http://img.example.test/a.jpg"),
    ).toBeNull();
    expect(
      orderLineCoverUrl("vendor_export", "https://127.0.0.1/a.jpg"),
    ).toBeNull();
    expect(
      orderLineCoverUrl("shop_order", "https://cdn.shopify.com/files/a.jpg"),
    ).toBe("https://cdn.shopify.com/files/a.jpg");
    expect(
      orderLineCoverUrl("shop_order", "https://img.example.test/a.jpg"),
    ).toBeNull();
    // Mail links are model-extracted; only the mail import's literal check admits them.
    expect(
      orderLineCoverUrl("mail_message", "https://img.example.test/a.jpg"),
    ).toBeNull();
    expect(orderLineCoverUrl("vendor_export", null)).toBeNull();
  });
});

describe("planOrderLineCovers", () => {
  it("plans one deterministic request per Product from agreeing lines", () => {
    const { plans, conflicts } = planOrderLineCovers([
      binding({ observationId: OBS_B, lineKey: "x:0" }),
      binding({ observationId: OBS_A, lineKey: "y:0" }),
      binding({
        productId: PRODUCT_2,
        imageUrl: "https://img.example.test/kettle.jpg",
      }),
    ]);
    expect(conflicts).toEqual([]);
    expect(plans).toEqual([
      {
        productId: PRODUCT_1,
        observationId: OBS_A,
        lineKey: "y:0",
        sourceUrl: "https://img.example.test/mug.jpg",
      },
      {
        productId: PRODUCT_2,
        observationId: OBS_A,
        lineKey: "abc:0",
        sourceUrl: "https://img.example.test/kettle.jpg",
      },
    ]);
  });

  it("refuses a Product bound to lines showing different variants", () => {
    expect(
      planOrderLineCovers([
        binding({ lineKey: "s:0", imageUrl: "https://img.example.test/s.jpg" }),
        binding({ lineKey: "m:0", imageUrl: "https://img.example.test/m.jpg" }),
      ]),
    ).toEqual({
      plans: [],
      conflicts: [{ productId: PRODUCT_1, reason: "variant_images" }],
    });
  });

  it("refuses a Product bound to lines carrying different identifiers", () => {
    expect(
      planOrderLineCovers([
        binding({ lineKey: "s:0", identifiers: ["SKU-S"] }),
        binding({ lineKey: "m:0", identifiers: ["SKU-M"] }),
      ]),
    ).toEqual({
      plans: [],
      conflicts: [{ productId: PRODUCT_1, reason: "variant_identifiers" }],
    });
  });

  it("asks for nothing when no bound line proves an image", () => {
    expect(
      planOrderLineCovers([
        binding({ imageUrl: null }),
        binding({ sourceKind: "mail_message" }),
      ]),
    ).toEqual({ plans: [], conflicts: [] });
  });
});
