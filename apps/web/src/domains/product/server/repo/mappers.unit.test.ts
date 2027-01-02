import { describe, expect, it } from "vite-plus/test";

import type { MappableProductExternalId } from "./external-id-types";
import { primaryGtinOf } from "./mappers";

const makeRow = (
  overrides: Partial<MappableProductExternalId> & {
    id: string;
    externalId: string;
  },
): MappableProductExternalId => ({
  entityKind: "product",
  entityId: "00000000-0000-4000-8000-000000000001",
  source: "gtin",
  kind: "gtin_14",
  url: null,
  isPrimary: false,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  deletedAt: null,
  ...overrides,
});

describe("primaryGtinOf", () => {
  it("ranks deterministically by (source='gtin' DESC, isPrimary DESC, createdAt ASC, id ASC) regardless of input order", () => {
    const oldest = makeRow({
      id: "00000000-0000-4000-8000-00000000000b",
      externalId: "00012345678905",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    const newer = makeRow({
      id: "00000000-0000-4000-8000-00000000000a",
      externalId: "00036000291452",
      createdAt: new Date("2026-01-02T00:00:00.000Z"),
    });

    // Neither row is marked isPrimary; oldest createdAt must win in both orders.
    expect(primaryGtinOf([newer, oldest])).toBe("00012345678905");
    expect(primaryGtinOf([oldest, newer])).toBe("00012345678905");

    // Equal createdAt ties break by id ASC in both orders.
    const sameTimeLowerId = makeRow({
      id: "00000000-0000-4000-8000-00000000000a",
      externalId: "00011111111116",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(primaryGtinOf([oldest, sameTimeLowerId])).toBe("00011111111116");
    expect(primaryGtinOf([sameTimeLowerId, oldest])).toBe("00011111111116");

    // Primary beats older non-primary, and source='gtin' beats non-gtin primary.
    const nonGtinPrimary = makeRow({
      id: "00000000-0000-4000-8000-000000000001",
      source: "upcitemdb",
      kind: "gtin_14",
      externalId: "00099999999994",
      isPrimary: true,
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    });
    const gtinPrimary = makeRow({
      id: "00000000-0000-4000-8000-0000000000ff",
      source: "gtin",
      kind: "gtin_14",
      externalId: "00022222222222",
      isPrimary: true,
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
    });
    expect(primaryGtinOf([nonGtinPrimary, newer, oldest])).toBe(
      "00012345678905",
    );
    expect(primaryGtinOf([oldest, gtinPrimary, nonGtinPrimary])).toBe(
      "00022222222222",
    );
  });

  it("ignores soft-deleted rows and falls back to non-gtin kind='gtin_14'", () => {
    const deletedGtin = makeRow({
      id: "00000000-0000-4000-8000-000000000001",
      externalId: "00012345678905",
      isPrimary: true,
      deletedAt: new Date("2026-01-05T00:00:00.000Z"),
    });
    const fallback = makeRow({
      id: "00000000-0000-4000-8000-000000000002",
      source: "upcitemdb",
      kind: "gtin_14",
      externalId: "00036000291452",
      isPrimary: false,
    });
    expect(primaryGtinOf([deletedGtin, fallback])).toBe("00036000291452");
    expect(primaryGtinOf([deletedGtin])).toBeNull();
  });
});
