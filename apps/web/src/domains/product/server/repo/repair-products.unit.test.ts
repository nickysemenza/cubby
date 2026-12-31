import { describe, expect, it } from "vite-plus/test";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";

import { normalizeProductSnapshotRow } from "./repair-products";

describe("normalizeProductSnapshotRow", () => {
  it("projects pre-migration snapshots with null sizeSystem onto migrated rows", () => {
    const saved = {
      id: "00000000-0000-4000-8000-000000000001",
      row: {
        id: "00000000-0000-4000-8000-000000000001",
        shortcode: "PRD-2345",
        name: "Synthetic Trail Bottle",
        size: "750 mL",
        sizeSystem: null,
        color: "Slate",
      },
    };
    const current = {
      id: saved.id,
      row: {
        id: saved.id,
        shortcode: "PRD-2345",
        name: "Synthetic Trail Bottle",
        size: "750 mL",
        color: "Slate",
      },
    };

    expect(digestValue(normalizeProductSnapshotRow(saved))).toBe(
      digestValue(current),
    );
  });

  it("folds non-null legacy sizeSystem identically to the retirement migration", () => {
    const saved = {
      id: "00000000-0000-4000-8000-000000000002",
      row: {
        id: "00000000-0000-4000-8000-000000000002",
        shortcode: "PRD-3456",
        name: "Synthetic Loafer",
        size: "38",
        sizeSystem: "ITA",
      },
    };
    const current = {
      id: saved.id,
      row: {
        id: saved.id,
        shortcode: "PRD-3456",
        name: "Synthetic Loafer",
        size: "IT 38",
      },
    };

    expect(digestValue(normalizeProductSnapshotRow(saved))).toBe(
      digestValue(current),
    );
  });

  it("drops classification-only sizeSystem values without changing size", () => {
    const saved = {
      id: "00000000-0000-4000-8000-000000000003",
      row: {
        id: "00000000-0000-4000-8000-000000000003",
        name: "Synthetic Tee",
        size: "M",
        sizeSystem: "Alpha",
      },
    };
    const current = {
      id: saved.id,
      row: {
        id: saved.id,
        name: "Synthetic Tee",
        size: "M",
      },
    };

    expect(digestValue(normalizeProductSnapshotRow(saved))).toBe(
      digestValue(current),
    );
  });

  it("still detects genuine subsequent edits to size or other columns", () => {
    const saved = {
      id: "00000000-0000-4000-8000-000000000004",
      row: {
        id: "00000000-0000-4000-8000-000000000004",
        name: "Synthetic Boot",
        size: "38",
        sizeSystem: "EU",
      },
    };
    const edited = {
      id: saved.id,
      row: {
        id: saved.id,
        name: "Synthetic Boot",
        size: "EU 39",
      },
    };

    expect(digestValue(normalizeProductSnapshotRow(saved))).not.toBe(
      digestValue(edited),
    );
  });

  it("leaves non-Product rows and post-migration snapshots untouched", () => {
    const externalIdRow = {
      id: "00000000-0000-4000-8000-000000000005",
      row: {
        id: "00000000-0000-4000-8000-000000000005",
        kind: "retailer_sku",
        externalId: "SKU-1",
      },
    };

    expect(normalizeProductSnapshotRow(externalIdRow)).toBe(externalIdRow);
  });
});
