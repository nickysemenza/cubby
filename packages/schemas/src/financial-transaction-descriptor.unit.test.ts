import { expect, it } from "vite-plus/test";

import { parseBankDescriptor } from "./financial-transaction-fields";

// Charges without a provider merchant search Gmail by their cleaned
// descriptor; the processor stays derivable for history review.
it.each([
  ["SQ *BLUE BOTTLE COFFEE SEATTLE WA", "square", "blue bottle coffee"],
  ["TST* JOES PIZZA #1234 PORTLAND OR", "toast", "joes pizza"],
  ["PAYPAL *SYNTHETICSHOP 4029357733", "paypal", "syntheticshop"],
  ["SP SYNTHETIC GOODS", "shopify", "synthetic goods"],
  ["SYNTHETIC HARDWARE 00123 SPRINGFIELD IL", null, "synthetic hardware"],
  ["SYNTHETIC GRILL SALT LAKE CITY UT", null, "synthetic grill"],
  ["SQ *12345", "square", null],
  // A ticket number glued to the city still lets `CITY ST` strip.
  ["ACME AIR 0123456789012SEATTLE WA", null, "acme air"],
  ["APEX AIRLINES HOUSTON TX", null, "apex airlines"],
  ["BLUE SKY CAFE SAN FRANCISCO CA", null, "blue sky cafe"],
  // Short alphanumeric names keep their digits.
  ["7ELEVEN 12345 SPRINGFIELD IL", null, "7eleven"],
  ["3M SUPPLY", null, "3m supply"],
  ["SFO2 NORTHSTAR KIOSK", null, "sfo2 northstar kiosk"],
  // Non-ASCII spaces are not processor separators in either engine.
  ["SP\u00A0SYNTHETIC GOODS", null, "sp synthetic goods"],
  [null, null, null],
] as const)("parses %s", (raw, processor, merchant) => {
  expect(parseBankDescriptor(raw)).toEqual({ processor, merchant });
});
