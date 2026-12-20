import { parseEntityRef, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { createEntity } from "tooling/factories/create";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertShipmentWithIdentity } from "~/domains/shipment/server/repo/shipment-identity-writer";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { shipmentItem } from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";

import { lookupEntityLabels, resolveLiveShortcode } from "./shortcode-resolver";

type TitledEntity =
  | "meal"
  | "purchase"
  | "plant"
  | "planting"
  | "gardenEntry"
  | "financialTransaction"
  | "shipment";

// A record's own `displayName` and the label every link to it shows are written
// separately (TypeScript and SQL), so they can drift apart.
describe("entity titles", () => {
  const ctx = withTestDb();
  const context = () => buildKernelContext(ctx.db, ctx.actor.userId);

  const titles = async (entity: TitledEntity, code: string) => {
    const result = await executeEntity(context(), {
      action: "get",
      entity,
      id: code,
      missing: "error",
    });
    if (result.action !== "get" || !result.item) throw new Error("not found");
    const id = await resolveLiveShortcode(ctx.db, code, entity);
    if (!id) throw new Error("unresolved");
    const labels = await lookupEntityLabels(ctx.db, [
      parseEntityRef(entity, id),
    ]);
    return {
      displayName:
        "displayName" in result.item ? result.item.displayName : null,
      label: [...labels.values()][0],
    };
  };
  const both = (title: string) => ({ displayName: title, label: title });

  it("names a meal by its name, recipes, slot, then day", async () => {
    const soup = await createEntity(context(), "recipe", { name: "Test soup" });
    const bread = await createEntity(context(), "recipe", {
      name: "Test bread",
    });
    const recipes = [soup, bread].map(({ id }, sortOrder) => ({
      recipeId: parseShortcodeFor("recipe", id),
      sortOrder,
    }));
    const date = "2026-01-02";
    const make = (
      overrides: Parameters<typeof createEntity<"meal">>[2],
    ): Promise<string> =>
      createEntity(context(), "meal", { date, ...overrides }).then(
        ({ id }) => id,
      );

    expect(
      await titles(
        "meal",
        await make({ name: "Test feast", mealType: "dinner", recipes }),
      ),
    ).toEqual(both("Test feast"));
    expect(
      await titles(
        "meal",
        await make({ name: null, mealType: "lunch", recipes }),
      ),
    ).toEqual(both("Test soup, Test bread"));
    expect(
      await titles("meal", await make({ name: null, mealType: "lunch" })),
    ).toEqual(both("Lunch"));
    expect(
      await titles("meal", await make({ name: null, mealType: null })),
    ).toEqual(both(date));
  });

  it("names purchases by vendor and label, date or order", async () => {
    const { id } = await createEntity(context(), "vendor", {
      name: "Test Store",
    });
    const vendorId = parseShortcodeFor("vendor", id);
    const make = (overrides: Parameters<typeof createEntity<"purchase">>[2]) =>
      createEntity(context(), "purchase", {
        vendorId,
        date: "2026-01-02",
        ...overrides,
      });
    expect(
      await titles("purchase", (await make({ orderId: "ORDER-1" })).id),
    ).toEqual(both("Test Store · Jan 2, 2026"));
    expect(
      await titles("purchase", (await make({ displayLabel: "Shelves" })).id),
    ).toEqual(both("Test Store · Shelves"));
    expect(
      await titles(
        "purchase",
        (await make({ displayLabel: "test store shelves" })).id,
      ),
    ).toEqual(both("test store shelves"));
  });

  it("names plants and plantings with their crop", async () => {
    const plant = await createEntity(context(), "plant", {
      name: "Test Purple",
      gardenGuideKey: "carrot",
    });
    const planting = await createEntity(context(), "planting", {
      plantId: parseShortcodeFor("plant", plant.id),
    });
    const title = await titles("plant", plant.id);
    expect(title.displayName).toMatch(/^Test Purple · Carrot/u);
    expect(title).toEqual(both(String(title.displayName)));
    expect(await titles("planting", planting.id)).toEqual(title);
  });

  it("names shipments by seller, contents, then carrier", async () => {
    const seller = await createEntity(context(), "vendor", {
      name: "Test Store",
    });
    const carrier = await createEntity(context(), "vendor", {
      name: "Test Carrier",
    });
    const purchase = await createEntity(context(), "purchase", {
      vendorId: parseShortcodeFor("vendor", seller.id),
    });
    const carrierId = await resolveLiveShortcode(ctx.db, carrier.id, "vendor");
    const purchaseId = await resolveLiveShortcode(
      ctx.db,
      purchase.id,
      "purchase",
    );
    const make = async (
      shortcode: string,
      values: { name?: string; purchaseId?: typeof purchaseId },
    ) => {
      await withTransactionDatabase(ctx.db, (db) =>
        insertShipmentWithIdentity(db, {
          shortcode,
          name: values.name ?? "Package",
          purchaseId: values.purchaseId ?? null,
          carrierId,
          purpose: "incoming",
        }),
      );
      return shortcode;
    };
    const addItem = async (code: string, name: string) => {
      const item = await createEntity(context(), "product", { name });
      const shipmentId = await resolveLiveShortcode(ctx.db, code, "shipment");
      const productId = await resolveLiveShortcode(ctx.db, item.id, "product");
      if (!shipmentId || !productId) throw new Error("unresolved");
      await getDb(ctx.db)
        .insert(shipmentItem)
        .values({ shipmentId, productId });
    };

    const unsold = await make("SHIP-TTAA", {});
    expect(await titles("shipment", unsold)).toEqual(
      both("Test Carrier package"),
    );
    await addItem(unsold, "Test lamp");
    expect(await titles("shipment", unsold)).toEqual(both("Test lamp"));

    const sold = await make("SHIP-TTAB", {
      purchaseId,
      name: "UPS · TEST123456",
    });
    expect(await titles("shipment", sold)).toEqual(both("Test Store"));
    await addItem(sold, "Test rug");
    expect(await titles("shipment", sold)).toEqual(
      both("Test Store · Test rug"),
    );
    await addItem(sold, "Test vase");
    expect(await titles("shipment", sold)).toEqual(
      both("Test Store · 2 items"),
    );

    const named = await make("SHIP-TTAC", { purchaseId, name: "Lighting" });
    expect(await titles("shipment", named)).toEqual(
      both("Test Store · Lighting"),
    );
  });

  it("names financial transactions by merchant, raw description, then kind", async () => {
    const account = await createEntity(context(), "financialAccount", {
      name: "Test Checking",
    });
    const accountId = parseShortcodeFor("financialAccount", account.id);
    const make = (
      overrides: Parameters<typeof createEntity<"financialTransaction">>[2],
    ) =>
      createEntity(context(), "financialTransaction", {
        accountId,
        ...overrides,
      });

    expect(
      await titles(
        "financialTransaction",
        (
          await make({
            merchant: "Test Market",
            rawDescription: "POS TEST MARKET",
            kind: "purchase",
          })
        ).id,
      ),
    ).toEqual(both("Test Market"));
    expect(
      await titles(
        "financialTransaction",
        (
          await make({
            merchant: "   ",
            rawDescription: "  POS TEST MARKET  ",
            kind: "purchase",
          })
        ).id,
      ),
    ).toEqual(both("POS TEST MARKET"));
    expect(
      await titles(
        "financialTransaction",
        (
          await make({
            merchant: null,
            rawDescription: null,
            kind: "credit_card_payment",
          })
        ).id,
      ),
    ).toEqual(both("Credit card payment"));
  });

  it("names garden entries by kind, date, and location", async () => {
    const bed = await createEntity(context(), "location", {
      name: "North Bed",
    });
    const locationId = parseShortcodeFor("location", bed.id);
    const make = (
      overrides: Parameters<typeof createEntity<"gardenEntry">>[2],
    ) =>
      createEntity(context(), "gardenEntry", {
        locationId,
        observedOn: "2026-01-02",
        ...overrides,
      });

    expect(
      await titles("gardenEntry", (await make({ kind: "note" })).id),
    ).toEqual(both("Note · 2026-01-02 · North Bed"));
    expect(
      await titles("gardenEntry", (await make({ kind: "harvest" })).id),
    ).toEqual(both("Harvest · 2026-01-02 · North Bed"));
  });
});
