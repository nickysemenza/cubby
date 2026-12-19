import { generatedEntityListFields } from "@cubby/schemas/entity-list-fields";
import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import { testShortcode } from "@cubby/schemas/testing";
import { SHIPMENT_MULTIPLE_MERCHANTS_KEY } from "@cubby/schemas/values/filter";
import { describe, expect, it } from "vite-plus/test";

import { groupRecordRef } from "./group-value-label";

const merchantChoice = generatedEntityListFields.shipment.grouping.find(
  (choice) => choice.key === "merchantGroupId",
);
const statusChoice = generatedEntityListFields.shipment.grouping.find(
  (choice) => choice.key === "shipmentStatus",
);

describe("groupRecordRef", () => {
  it("returns an entity ref for a matching target shortcode", () => {
    expect(merchantChoice).toBeDefined();
    const vendorCode = testShortcode("vendor", "VND-4K7M");
    expect(groupRecordRef(merchantChoice, vendorCode)).toEqual({
      entityKind: "vendor",
      entityId: vendorCode,
    });
  });

  it("excludes non-record sentinels and non-matching shortcodes from entity lookups", () => {
    expect(merchantChoice).toBeDefined();
    expect(statusChoice).toBeDefined();
    expect(
      groupRecordRef(merchantChoice, SHIPMENT_MULTIPLE_MERCHANTS_KEY),
    ).toBeUndefined();
    expect(groupRecordRef(merchantChoice, FILTER_NONE)).toBeUndefined();
    expect(
      groupRecordRef(merchantChoice, testShortcode("product", "PRD-4K7M")),
    ).toBeUndefined();
    expect(
      groupRecordRef(statusChoice, testShortcode("vendor", "VND-4K7M")),
    ).toBeUndefined();
    expect(
      groupRecordRef(undefined, testShortcode("vendor", "VND-4K7M")),
    ).toBeUndefined();
  });
});
