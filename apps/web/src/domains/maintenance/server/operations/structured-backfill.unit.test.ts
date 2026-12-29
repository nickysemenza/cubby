/** Synthetic Products: one backfill page planned against batch-loaded guards. */
import type { ActorContext } from "@cubby/schemas/context";
import type { VendorId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { fieldsPlanOf } from "~/server/ai/fields/repo/plan";

import {
  backfillCandidates,
  explicitBrandIsSeller,
  fieldSettlement,
  lineBrandId,
  selectPageBackfills,
  SetBackfillUnsupported,
  type AgreedStructuredIdentity,
  type BackfillGuards,
  type BackfillProductRow,
} from "./structured-backfill";

const BRAND_A = "00000000-0000-4000-8000-0000000000a1" as VendorId;
const BRAND_B = "00000000-0000-4000-8000-0000000000b2" as VendorId;
const SELLER = "00000000-0000-4000-8000-0000000000c3" as VendorId;

const product = (
  n: number,
  fields: Partial<BackfillProductRow> = {},
): BackfillProductRow => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  shortcode: `PRD-TST${n}`,
  name: `Sample Item ${n}`,
  brandId: null,
  model: null,
  color: null,
  size: null,
  sizeSystem: null,
  attributes: {},
  ...fields,
});

const agreed = (
  fields: Partial<AgreedStructuredIdentity>,
): AgreedStructuredIdentity => ({
  brandId: null,
  model: null,
  color: null,
  size: null,
  sizeSystem: null,
  ...fields,
});

const guardsFor = (
  rows: readonly BackfillProductRow[],
  overrides: Partial<BackfillGuards> = {},
): BackfillGuards => ({
  current: new Map(rows.map((row) => [row.id, row])),
  held: new Map(),
  identityPeers: new Set(),
  liveBrands: new Set([BRAND_A, BRAND_B]),
  ...overrides,
});

const member: ActorContext = {
  userId: "user-test",
  channel: "web",
} as ActorContext;

describe("selectPageBackfills", () => {
  it("treats absent sizes and reordered attributes as the same claimed variant", () => {
    const first = product(1, {
      name: "Sample jacket",
      attributes: { color: "Blue", edition: "First" },
    });
    const second = product(2, {
      name: first.name,
      size: "",
      attributes: { edition: "First", color: "Blue" },
    });
    const rows = [first, second];
    const identities = new Map(
      rows.map((row) => [row.id, agreed({ brandId: BRAND_A })]),
    );
    const selection = selectPageBackfills(
      rows,
      identities,
      guardsFor(rows),
      10,
    );
    expect(selection.skippedCollisions).toBe(1);
    expect(selection.planned.map(({ before }) => before.id)).toEqual([
      first.id,
    ]);
  });

  it("never fills a member-held field and counts it", () => {
    const row = product(1);
    const identities = new Map([
      [row.id, agreed({ brandId: BRAND_A, model: "X-100", color: "Navy" })],
    ]);
    const selection = selectPageBackfills(
      [row],
      identities,
      guardsFor([row], { held: new Map([[row.id, new Set(["color"])]]) }),
      10,
    );
    expect(selection.planned).toEqual([
      { before: row, patch: { brandId: BRAND_A, model: "X-100" } },
    ]);
    expect(selection.skippedMemberCleared).toBe(1);
  });

  it("plans from live columns, so a concurrently filled field is left alone", () => {
    const row = product(1);
    const live = { ...row, model: "Kept-1" };
    const selection = selectPageBackfills(
      [row],
      new Map([[row.id, agreed({ model: "X-100", size: "M" })]]),
      guardsFor([live]),
      10,
    );
    expect(selection.planned[0]?.patch).toEqual({ size: "M" });
  });

  it("drops a Brand another live Product holds under that name, in the database or earlier in the page", () => {
    const first = product(1, { name: "Shared Name" });
    const second = product(2, { name: "Shared Name" });
    const third = product(3);
    const identities = new Map([
      [first.id, agreed({ brandId: BRAND_A, model: "M-1" })],
      [second.id, agreed({ brandId: BRAND_A, model: "M-2" })],
      [third.id, agreed({ brandId: BRAND_B, color: "Red" })],
    ]);
    const selection = selectPageBackfills(
      [first, second, third],
      identities,
      guardsFor([first, second, third], {
        identityPeers: new Set([third.id]),
      }),
      10,
    );
    expect(selection.planned.map((entry) => entry.patch)).toEqual([
      { brandId: BRAND_A, model: "M-1" },
      { model: "M-2" },
      { color: "Red" },
    ]);
    expect(selection.skippedCollisions).toBe(2);
  });

  it("lets variants share a name and Brand, and drops a size that makes two the same", () => {
    const vintage = (
      n: number,
      year: string,
      brandId = null as string | null,
    ) =>
      product(n, {
        name: "Shared Name",
        brandId,
        attributes: { vintage: year },
      });
    const rows = [
      vintage(1, "2019"),
      vintage(2, "2020"),
      vintage(3, "2021", BRAND_A),
      vintage(4, "2021", BRAND_A),
    ];
    const selection = selectPageBackfills(
      rows,
      new Map([
        [rows[0]!.id, agreed({ brandId: BRAND_A })],
        [rows[1]!.id, agreed({ brandId: BRAND_A })],
        [rows[2]!.id, agreed({ size: "750 mL" })],
        [rows[3]!.id, agreed({ size: "750 mL", sizeSystem: "ml", model: "M" })],
      ]),
      guardsFor(rows),
      10,
    );
    expect(selection.planned.map((entry) => entry.patch)).toEqual([
      { brandId: BRAND_A },
      { brandId: BRAND_A },
      { size: "750 mL" },
      { model: "M" },
    ]);
    expect(selection.skippedCollisions).toBe(1);
  });

  it("skips a Product whose Brand is gone and one deleted since the page read", () => {
    const goneBrand = product(1);
    const deleted = product(2);
    const selection = selectPageBackfills(
      [goneBrand, deleted],
      new Map([
        [goneBrand.id, agreed({ brandId: BRAND_A, model: "M-1" })],
        [deleted.id, agreed({ model: "M-2" })],
      ]),
      guardsFor([goneBrand], { liveBrands: new Set() }),
      10,
    );
    expect(selection.planned).toEqual([]);
    expect(selection.scanned).toBe(2);
  });

  it("stops at the limit with the last planned row as the cursor, even on the page's last row", () => {
    const rows = [product(1), product(2), product(3)];
    const identities = new Map(
      rows.map((row) => [row.id, agreed({ model: `M-${row.id.slice(-1)}` })]),
    );
    const stopped = selectPageBackfills(rows, identities, guardsFor(rows), 2);
    expect(stopped.planned).toHaveLength(2);
    expect(stopped.scanned).toBe(2);
    expect(stopped.last?.id).toBe(rows[1]!.id);
    expect(stopped.reachedLimit).toBe(true);

    const exact = selectPageBackfills(rows, identities, guardsFor(rows), 3);
    expect(exact.scanned).toBe(3);
    expect(exact.reachedLimit).toBe(true);

    const open = selectPageBackfills(rows, identities, guardsFor(rows), 4);
    expect(open.reachedLimit).toBe(false);
  });

  it("only rows an agreed identity could fill need guards", () => {
    const fillable = product(1);
    const full = product(2, {
      brandId: BRAND_A,
      model: "M",
      color: "C",
      size: "S",
    });
    const silent = product(3);
    expect(
      backfillCandidates(
        [fillable, full, silent],
        new Map([
          [fillable.id, agreed({ size: "L" })],
          [full.id, agreed({ size: "L" })],
        ]),
      ).map((row) => row.id),
    ).toEqual([fillable.id]);
  });
});

describe("order-line Brand resolution", () => {
  const seller = { id: SELLER, name: "Sample Outfitters", aliases: ["SO"] };

  it("binds the seller when the explicit brand is one of its names, without a lookup", () => {
    expect(explicitBrandIsSeller("sample outfitters", seller)).toBe(true);
    expect(
      lineBrandId(
        { explicitBrand: "SO", sellerNamedInTitle: false },
        seller,
        () => {
          throw new Error("looked up");
        },
      ),
    ).toBe(SELLER);
  });

  it("uses the looked-up Vendor for another explicit brand, and the seller only when the title names it", () => {
    expect(
      lineBrandId(
        { explicitBrand: "Other Maker", sellerNamedInTitle: true },
        seller,
        (name) => (name === "Other Maker" ? BRAND_A : null),
      ),
    ).toBe(BRAND_A);
    expect(
      lineBrandId(
        { explicitBrand: null, sellerNamedInTitle: true },
        seller,
        () => null,
      ),
    ).toBe(SELLER);
    expect(
      lineBrandId(
        { explicitBrand: null, sellerNamedInTitle: false },
        seller,
        () => null,
      ),
    ).toBeNull();
  });
});

describe("fieldSettlement", () => {
  const plan = fieldsPlanOf("product");

  it("records an assignment only for a filled `fields` column", () => {
    const productId = product(1).id;
    const settled = fieldSettlement(
      plan,
      member,
      productId,
      { brandId: null, model: null },
      { brandId: BRAND_A, model: "M-1" },
    );
    expect(settled.decisions).toEqual([
      expect.objectContaining({
        channel: "assignment",
        kind: "set",
        subject: `product:${productId}`,
        slot: "brandId",
        value: BRAND_A,
        actorKind: "member",
        actorId: "user-test",
      }),
    ]);
    expect(
      fieldSettlement(plan, member, productId, { model: null }, { model: "M" })
        .decisions,
    ).toEqual([]);
  });

  it("refuses a fill over a value Cubby held, which needs a veto", () => {
    const autoPlan = {
      ...plan!,
      fields: [
        {
          key: "model",
          mode: "fill" as const,
          apply: "auto" as const,
          fillOnly: false,
          undecided: null,
          reference: null,
          basis: [],
          parents: [],
        },
      ],
    };
    expect(() =>
      fieldSettlement(
        autoPlan,
        member,
        product(1).id,
        { model: "Old" },
        { model: "New" },
      ),
    ).toThrow(SetBackfillUnsupported);
  });
});
