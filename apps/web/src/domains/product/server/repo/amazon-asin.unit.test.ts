import { expect, it } from "vite-plus/test";

import { amazonAsin } from "./amazon-asin";

it("accepts product ASINs only from HTTP(S) Amazon marketplaces", () => {
  expect(amazonAsin("https://www.amazon.com/dp/b0synmug01")).toBe("B0SYNMUG01");
  expect(amazonAsin("https://smile.amazon.co.uk/gp/product/B0SYNMUG01")).toBe(
    "B0SYNMUG01",
  );
  for (const url of [
    "https://amazon.example.test/dp/B0SYNMUG01",
    "https://www.amazon.com.example.test/dp/B0SYNMUG01",
    "ftp://www.amazon.com/dp/B0SYNMUG01",
    "not a URL",
  ]) {
    expect(amazonAsin(url)).toBeNull();
  }
});
