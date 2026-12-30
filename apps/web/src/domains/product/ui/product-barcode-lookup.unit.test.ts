import type { FieldValues, UseFormReturn } from "react-hook-form";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import type { OperationWireValue } from "~/lib/operation-result";

import { applyBarcodeLookup } from "./product-barcode-lookup";

const UPC = "012345678905";

const providerMatch = {
  upc: UPC,
  name: "Synthetic Kettle",
  manufacturer: "Synthetic Makers",
  brand: "Synthetic Goods",
  category: null,
  description: null,
  priceDollars: 18.5,
  imageUrl: null,
  source: "manual",
  cached: true,
};

function makeForm(initial: FieldValues) {
  const values: FieldValues = { ...initial };
  const setValue = vi.fn((key: string, value: unknown) => {
    values[key] = value;
  });
  const form = {
    getValues: () => ({ ...values }),
    setValue,
  } as unknown as UseFormReturn<FieldValues>;
  return { form, values, setValue };
}

describe("applyBarcodeLookup", () => {
  const lookup = vi.fn(async (): Promise<OperationWireValue> => null);
  let restore: () => void;

  beforeEach(() => {
    lookup.mockReset().mockResolvedValue(null);
    restore = overrideOperationDispatch(async (operation) => {
      if (operation === "upc.lookup") return { ok: true, data: await lookup() };
      throw new Error(`${operation} is not available in this test`);
    });
  });

  afterEach(() => {
    restore();
  });

  it("fills name and brand but never fills a price field even when keepExisting is false", async () => {
    lookup.mockResolvedValueOnce(providerMatch);
    const { form, values, setValue } = makeForm({
      name: "",
      brandId: null,
      price: null,
    });
    const resolve = vi.fn(async () => "VND-AAAA");

    const answer = await applyBarcodeLookup({
      form,
      brands: { resolve } as unknown as Parameters<
        typeof applyBarcodeLookup
      >[0]["brands"],
      barcode: UPC,
      keepExisting: false,
    });

    expect(answer).toMatchObject({
      filled: ["name", "brand"],
      brandError: null,
    });
    expect(values).toEqual({
      name: "Synthetic Kettle",
      brandId: "VND-AAAA",
      price: null,
    });
    expect(setValue).not.toHaveBeenCalledWith(
      "price",
      expect.anything(),
      expect.anything(),
    );
  });

  it("keeps existing name and brand and leaves price untouched when keepExisting is true", async () => {
    lookup.mockResolvedValueOnce(providerMatch);
    const { form, values, setValue } = makeForm({
      name: "Existing Kettle",
      brandId: "VND-KEEP",
      price: null,
    });
    const resolve = vi.fn(async () => "VND-NEW1");

    const answer = await applyBarcodeLookup({
      form,
      brands: { resolve } as unknown as Parameters<
        typeof applyBarcodeLookup
      >[0]["brands"],
      barcode: UPC,
      keepExisting: true,
    });

    expect(answer).toMatchObject({
      filled: [],
      brandError: null,
    });
    expect(values).toEqual({
      name: "Existing Kettle",
      brandId: "VND-KEEP",
      price: null,
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(setValue).not.toHaveBeenCalled();
  });
});
