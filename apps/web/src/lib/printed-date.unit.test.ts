import { expect, it } from "vite-plus/test";

import { normalizeExtractedDate, printedMonth } from "./printed-date";

it("normalizes printed receipt dates into ISO calendar days", () => {
  expect(normalizeExtractedDate("2026-04-05")).toBe("2026-04-05");
  expect(normalizeExtractedDate("April 5, 2026")).toBe("2026-04-05");
  expect(normalizeExtractedDate("Apr 5, 2026")).toBe("2026-04-05");
  expect(normalizeExtractedDate("5 Apr 2026")).toBe("2026-04-05");
  expect(normalizeExtractedDate("04/05/2026")).toBe("2026-04-05");
  expect(normalizeExtractedDate("2026-04-05T14:30:00")).toBe("2026-04-05");
  expect(normalizeExtractedDate("2026-04-05T14:30:00Z")).toBe(
    "2026-04-05T14:30:00Z",
  );
  expect(normalizeExtractedDate("not a date")).toBeNull();
  expect(normalizeExtractedDate("2026-02-30")).toBeNull();
  expect(normalizeExtractedDate("Feb 30, 2026")).toBeNull();
  expect(normalizeExtractedDate("Feb. 29, 2028")).toBe("2028-02-29");
});

it("knows a month by its full or short name only", () => {
  expect(["May", "sept", "SEP", "September"].map(printedMonth)).toEqual([
    5, 9, 9, 9,
  ]);
  expect(["Marble", "Ju", "Septem", ""].map(printedMonth)).toEqual([
    null,
    null,
    null,
    null,
  ]);
});
