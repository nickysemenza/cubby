import { vendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { provenControlledVendor } from "./controlled-mail-import";

const first = vendorId.parse("00000000-0000-4000-8000-0000000000a1");
const second = vendorId.parse("00000000-0000-4000-8000-0000000000a2");
const other = vendorId.parse("00000000-0000-4000-8000-0000000000a3");
const sellers = [
  { id: first, terms: ["first.example", "orders@platform.example"] },
  { id: second, terms: ["second.example", "orders@platform.example"] },
];

describe("the Vendor a controlled import can prove", () => {
  it.each([
    [
      "a recorded Vendor that was selected",
      second,
      "orders@first.example",
      second,
    ],
    [
      "a recorded Vendor that was not selected",
      other,
      "orders@first.example",
      null,
    ],
    [
      "a sender one Vendor uses",
      null,
      "Shop <orders@mail.first.example>",
      first,
    ],
    ["a sender both Vendors use", null, "orders@platform.example", null],
    ["a sender neither Vendor uses", null, "orders@unknown.example", null],
    ["no sender", null, null, null],
  ])("among several, from %s", (_case, recorded, sender, expected) => {
    expect(
      provenControlledVendor([first, second], sellers, {
        vendorId: recorded,
        sender,
      }),
    ).toBe(expected);
  });

  it("keeps unattributed mail for a request with one Vendor", () => {
    expect(
      provenControlledVendor([first], sellers.slice(0, 1), {
        vendorId: null,
        sender: "receipts@processor.example",
      }),
    ).toBe(first);
  });
});
