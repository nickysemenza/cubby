import { expect, it } from "vite-plus/test";

import { corroboratesOrderId } from "./mail-order-proof";
const id = "SYN-1001";
const body = "Reference · SYN-1001";
const original = {
  preheader: "Your purchase SYN-1001 is confirmed",
  bodyText: body,
};
it("verifies a contiguous citation without interpreting a vendor label", () => {
  expect(corroboratesOrderId(id, "Reference ·\nSYN-1001", original, [])).toBe(
    true,
  );
  expect(corroboratesOrderId(id, id, original, [])).toBe(true);
});
it("holds missing, unrelated, split, truncated or conflicting citations", () => {
  for (const quote of [
    null,
    "Reference",
    "Reference: SYN-1001",
    "SYN-100",
    "SYN-1001 extra",
  ]) {
    expect(corroboratesOrderId(id, quote, original, [])).toBe(false);
  }
  for (const content of [
    { ...original, preheader: null, snippet: body },
    { ...original, preheader: id + "-B" },
    { ...original, bodyText: null },
    { ...original, bodyText: body + "-B and unrelated " + id },
    { ...original, bodyText: "Reference · ASYN-1001" },
  ])
    expect(corroboratesOrderId(id, body, content, [])).toBe(false);
});
it("keeps observed and recognizable tracking numbers out of order identity", () => {
  expect(
    corroboratesOrderId(id, id, original, [
      { number: "SYN1001", carrier: null },
    ]),
  ).toBe(false);
  const ups = "1Z999AA10000000001";
  expect(
    corroboratesOrderId(ups, ups, { preheader: ups, bodyText: ups }, []),
  ).toBe(false);
});
