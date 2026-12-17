import { expect, it } from "vite-plus/test";

import { qualityCheckValues } from "./quality-check-values";

it("reports an empty field as empty and leaves an unread field out", () => {
  const values = qualityCheckValues(
    "product",
    { name: "Synthetic lamp", model: null, displayImages: [] },
    (value) => ({ value, truncated: false }),
  );
  expect(values?.find((read) => read.field === "name")?.value).toBe(
    "Synthetic lamp",
  );
  expect(
    values?.filter((read) => read.field === "displayImages"),
  ).toMatchObject([{ value: [], envelope: null }]);
  expect(values?.some((read) => read.field === "manufacturerId")).toBe(false);
});
