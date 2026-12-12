/** Synthetic order-line identities: agreement and member-safe backfill plans. */
import type { VendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  agreedStructuredIdentity,
  planStructuredBackfill,
} from "~/server/domains/maintenance/operations/converge-product-identity";

const BRAND_A = "00000000-0000-4000-8000-0000000000a1" as VendorId;
const BRAND_B = "00000000-0000-4000-8000-0000000000b2" as VendorId;

const line = (
  fields: Partial<{
    brandId: VendorId;
    model: string;
    color: string;
    size: string;
    sizeSystem: string;
  }>,
) => ({
  brandId: fields.brandId ?? null,
  model: fields.model ?? null,
  color: fields.color ?? null,
  size: fields.size ?? null,
  sizeSystem: fields.sizeSystem ?? null,
});

const empty = {
  brandId: null,
  model: null,
  color: null,
  size: null,
  sizeSystem: null,
};

describe("agreedStructuredIdentity", () => {
  it("keeps values every stating line agrees on, by canonical key", () => {
    expect(
      agreedStructuredIdentity([
        line({ brandId: BRAND_A, model: "A-1234", color: "Navy", size: "M" }),
        line({ brandId: BRAND_A, model: "a1234" }),
        line({}),
      ]),
    ).toEqual({
      brandId: BRAND_A,
      model: "A-1234",
      color: "Navy",
      size: "M",
      sizeSystem: null,
    });
  });

  it("drops a field two lines disagree on, including color shades, compound order, and size systems", () => {
    const agreed = agreedStructuredIdentity([
      line({ brandId: BRAND_A, color: "Navy", size: "M" }),
      line({ brandId: BRAND_B, color: "Black", size: "M" }),
    ]);
    expect(agreed.brandId).toBeNull();
    expect(agreed.color).toBeNull();
    expect(agreed.size).toBe("M");

    expect(
      agreedStructuredIdentity([
        line({ color: "Light Blue" }),
        line({ color: "Dark Blue" }),
      ]).color,
    ).toBeNull();
    expect(
      agreedStructuredIdentity([
        line({ color: "Black/White" }),
        line({ color: "White/Black" }),
      ]).color,
    ).toBeNull();
    expect(
      agreedStructuredIdentity([
        line({ size: "8", sizeSystem: "US" }),
        line({ size: "8", sizeSystem: "UK" }),
      ]),
    ).toMatchObject({ size: null, sizeSystem: null });
    expect(
      agreedStructuredIdentity([
        line({ size: "8" }),
        line({ size: "8", sizeSystem: "US" }),
      ]),
    ).toMatchObject({ size: "8", sizeSystem: "US" });
  });

  it("returns nothing without lines", () => {
    expect(agreedStructuredIdentity([])).toEqual(empty);
  });
});

describe("planStructuredBackfill", () => {
  const agreed = {
    brandId: BRAND_A,
    model: "A-1234",
    color: "Navy",
    size: "32x30",
    sizeSystem: "waist",
  };

  it("fills only empty fields, with the size system riding on size", () => {
    expect(
      planStructuredBackfill(
        { ...empty, color: "Black" },
        agreed,
        new Set<string>(),
      ),
    ).toEqual({
      patch: {
        brandId: BRAND_A,
        model: "A-1234",
        size: "32x30",
        sizeSystem: "waist",
      },
      held: [],
    });
  });

  it("never refills a field a person cleared or chose", () => {
    expect(
      planStructuredBackfill(empty, agreed, new Set(["brandId", "size"])),
    ).toEqual({
      patch: { model: "A-1234", color: "Navy" },
      held: ["brandId", "size"],
    });
  });
});
