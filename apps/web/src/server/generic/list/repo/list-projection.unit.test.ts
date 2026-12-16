import { rawProductList } from "@cubby/schemas/product-raw-read";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { expenseListReadProjection } from "~/domains/expense/ui/list-read";
import { imageListReadProjection } from "~/domains/image/ui/list-read";
import { ingredientListReadProjection } from "~/domains/ingredient/ui/list-read";
import { inventoryListReadProjection } from "~/domains/inventory/ui/list-read";
import { locationListReadProjection } from "~/domains/location/ui/list-read";
import { mealListReadProjection } from "~/domains/meal/ui/list-read";
import { declaredListReadProjection } from "~/entity/entity-list/list-read-demand";
import { plantRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.plant.gen";
import { productRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.product.gen";
import { shipmentRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.shipment.gen";
import { entityMetadata } from "~/entity/metadata";
import { listEntities } from "~/entity/model/list-contracts";
import { db, type Database } from "~/server/db";
import { createDatabase } from "~/server/db/database-runtime";
import * as readBoundary from "~/server/entity-kernel/read.boundary";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";
import {
  selectListReadRows,
  validateListReadRows,
} from "~/server/generic/list/repo/list-read-schema";

import { listReadPlan, selectedListProjection } from "./list-projection";

describe("list projection group execution", () => {
  it("starts admitted ID batches before rows arrive and reuses transitive loads only within that page", async () => {
    type Row = { id: string; shortcode: string };
    const selected = selectedListProjection(plantRepositoryReadSchema, [
      "ingredientName",
    ]);
    const pageIds = ["private-one"];
    let loads = 0;
    const pending = Promise.withResolvers<Map<string, string>>();
    const plan = listReadPlan<Row>(plantRepositoryReadSchema, {
      bindings: (bind) => {
        const names = bind.ids(({ ids }) => {
          loads++;
          expect(ids).toEqual(pageIds);
          return pending.promise;
        });
        const combined = bind.ids(async (page) => ({
          names: await names.load(page),
        }));
        return [
          combined.fields(
            z.object({ ingredientName: z.string().nullable() }),
            (row, loaded) => ({
              ingredientName: loaded.names.get(row.id) ?? null,
            }),
          ),
        ];
      },
    });
    const idsOnly = selectedListProjection(plantRepositoryReadSchema, ["id"]);
    plan.prefetch(db, pageIds, idsOnly);
    plan.prefetch(db, [], selected);
    expect(loads).toBe(0);
    const early = plan.prefetch(db, pageIds, selected);
    expect(loads).toBe(1);
    pending.resolve(new Map([["private-one", "Synthetic ingredient"]]));
    const rows = [{ id: "private-one", shortcode: "PLANT-4K7M" }];
    expect(
      await plan.read(db, rows, selected, undefined, "stored", early),
    ).toEqual([{ id: "PLANT-4K7M", ingredientName: "Synthetic ingredient" }]);
    expect(loads).toBe(1);
    await plan.read(db, rows, selected);
    expect(loads).toBe(2);
  });

  it("surfaces an early ID-batch failure when the complete page is read", async () => {
    const plan = listReadPlan<{ id: string; shortcode: string }>(
      plantRepositoryReadSchema,
      {
        bindings: (bind) => {
          const names = bind.ids(async () => {
            throw new Error("Synthetic ID batch failure");
          });
          return [
            names.fields(
              z.object({ ingredientName: z.string().nullable() }),
              () => ({ ingredientName: null }),
            ),
          ];
        },
      },
    );
    const projection = selectedListProjection(plantRepositoryReadSchema, [
      "ingredientName",
    ]);
    // A failed row load can abandon a prefetch before hydration observes it.
    plan.prefetch(db, ["private-abandoned"], projection);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const early = plan.prefetch(db, ["private-one"], projection);
    await expect(
      plan.read(
        db,
        [{ id: "private-one", shortcode: "PLANT-4K7M" }],
        projection,
        undefined,
        "stored",
        early,
      ),
    ).rejects.toThrow("Synthetic ID batch failure");
  });

  // Skipped FKs, loaded nulls and missing required/defaulted outputs are three
  // distinct states. Shared page dependencies must never run per row.
  it("assembles only admitted canonical fields and memoizes typed page batches", async () => {
    type Row = { id: string; shortcode: string; ingredientId: string | null };
    let batches = 0;
    const plan = listReadPlan<Row>(plantRepositoryReadSchema, {
      references: { ingredientId: { kind: "public" } },
      bindings: (bind) => {
        const batch = bind.batch(async ({ rows }) => {
          batches++;
          return new Map(rows.map((row) => [row.id, "Synthetic ingredient"]));
        });
        return [
          batch.fields(
            z.object({ ingredientName: z.string().nullable() }),
            (row, names) => ({ ingredientName: names.get(row.id) ?? null }),
          ),
        ];
      },
    });
    const rows = [
      { id: "private-one", shortcode: "PLANT-4K7M", ingredientId: null },
      { id: "private-two", shortcode: "PLANT-8R2T", ingredientId: null },
    ];
    const ids = selectedListProjection(plantRepositoryReadSchema, ["id"]);
    expect(await plan.read(db, rows, ids)).toEqual([
      { id: "PLANT-4K7M" },
      { id: "PLANT-8R2T" },
    ]);
    expect(batches).toBe(0);
    expect(
      await plan.read(db, [{ ...rows[0]!, ingredientId: "private-uuid" }], ids),
    ).toEqual([{ id: "PLANT-4K7M" }]);
    const selected = selectedListProjection(plantRepositoryReadSchema, [
      "ingredientId",
      "ingredientName",
    ]);
    expect(await plan.read(db, rows, selected)).toEqual([
      {
        id: "PLANT-4K7M",
        ingredientId: null,
        ingredientName: "Synthetic ingredient",
      },
      {
        id: "PLANT-8R2T",
        ingredientId: null,
        ingredientName: "Synthetic ingredient",
      },
    ]);
    expect(batches).toBe(1);
    const lookup = listReadPlan<Row>(plantRepositoryReadSchema, {
      references: {
        ingredientId: {
          kind: "lookup",
          name: "ingredientName",
          missing: "null",
        },
      },
    });
    expect(await lookup.read(db, rows, selected)).toEqual(
      rows.map((row) => ({
        id: row.shortcode,
        ingredientId: null,
        ingredientName: null,
      })),
    );
    expect(await plan.read(db, [], selected)).toEqual([]);
    expect(batches).toBe(1);
    await expect(
      plan.read(db, [{ ...rows[0]!, ingredientId: "private-uuid" }], selected),
    ).rejects.toThrow("Invalid");
    const missing = listReadPlan<Row>(productRepositoryReadSchema, {
      bindings: (bind) => [
        bind(rawProductList.pick({ unitPrice: true }).partial(), () => ({})),
      ],
    });
    await expect(
      missing.read(
        db,
        [{ id: "private", shortcode: "PRD-4K7M", ingredientId: null }],
        selectedListProjection(productRepositoryReadSchema, ["unitPrice"]),
      ),
    ).rejects.toThrow("Requested record field was not loaded: unitPrice");
    expect(() =>
      listReadPlan<Row>(plantRepositoryReadSchema, {
        bindings: (bind) => [
          bind(z.object({ unknownField: z.string() }), () => ({
            unknownField: "x",
          })),
        ],
      }),
    ).toThrow("Unknown list binding field");
    expect(() =>
      listReadPlan<Row>(productRepositoryReadSchema, {
        bindings: (bind) => [
          bind(rawProductList.pick({ unitPrice: true }), () => ({
            unitPrice: null,
          })),
          bind(rawProductList.pick({ unitPrice: true }), () => ({
            unitPrice: null,
          })),
        ],
      }),
    ).toThrow("Multiple list binding writers");
    await expect(plan.read(db, [], ["unknownField"])).rejects.toThrow(
      "Unknown list field",
    );
  });
  // Selected reads must reject misspelled demand even for empty pages, and
  // never let schema defaults hide unloaded fields.
  it("rejects absent defaulted fields", async () => {
    const client = await metadataQueryClient();
    const projections = new Map([
      ["image", imageListReadProjection],
      ["ingredient", ingredientListReadProjection],
      ["location", locationListReadProjection],
      ["meal", mealListReadProjection],
      ["expense", expenseListReadProjection],
      ["inventory", inventoryListReadProjection],
    ]);
    for (const entity of listEntities) {
      const visibility = Object.fromEntries(
        entityMetadata(client, entity).fields.fields.map((field) => [
          field.display.columnId ?? field.key,
          true,
        ]),
      );
      for (const visible of [
        undefined,
        { ...visibility, children: true, inventoryEntries: true },
      ]) {
        const demand = (projections.get(entity) ?? declaredListReadProjection)(
          client,
          entity,
          visible,
        );
        expect(() =>
          selectedListProjection(
            ENTITY_REPOSITORY_READ_SCHEMAS[entity],
            demand ?? [],
          ),
        ).not.toThrow();
      }
    }
    const projection = selectedListProjection(productRepositoryReadSchema, [
      "unitPrice",
    ]);
    expect(() =>
      selectListReadRows(
        productRepositoryReadSchema,
        [{ id: "PRD-4K7M" }],
        projection,
      ),
    ).toThrow("Requested record field was not loaded: unitPrice");
    expect(
      selectListReadRows(
        productRepositoryReadSchema,
        [{ id: "PRD-4K7M", unitPrice: null }],
        projection,
      ),
    ).toEqual([{ id: "PRD-4K7M", unitPrice: null }]);
    const loaded = { id: "PRD-4K7M", unitPrice: null, unitMappings: [] };
    expect(
      validateListReadRows(productRepositoryReadSchema, [loaded], projection),
    ).toEqual([loaded]);
    expect(
      selectListReadRows(productRepositoryReadSchema, [loaded], projection),
    ).toEqual([{ id: "PRD-4K7M", unitPrice: null }]);
    expect(() =>
      selectedListProjection(productRepositoryReadSchema, ["unknownField"]),
    ).toThrow("Unknown list field");
  });

  it("keeps machinery synchronous without consuming a prefetch limiter slot or marking row bindings", async () => {
    const started: string[] = [];
    const gateA = Promise.withResolvers<Map<string, string | null>>();
    const gateB = Promise.withResolvers<Map<string, string | null>>();
    const plan = listReadPlan<{ id: string; shortcode: string }>(
      productRepositoryReadSchema,
      {
        bindings: (bind) => {
          const batchA = bind.ids(() => {
            started.push("A");
            return gateA.promise;
          });
          const batchB = bind.ids(() => {
            started.push("B");
            return gateB.promise;
          });
          return [
            batchA.fields(
              rawProductList.pick({ brandName: true }),
              (row, loaded) => ({ brandName: loaded.get(row.id) ?? null }),
            ),
            batchB.fields(
              rawProductList.pick({ unitPriceLabel: true }),
              (row, loaded) => ({ unitPriceLabel: loaded.get(row.id) ?? null }),
            ),
          ];
        },
      },
    );

    const machineryOnly = selectedListProjection(productRepositoryReadSchema, [
      "id",
      "machinery",
    ]);
    expect(plan.hasRowBindings(machineryOnly, "list")).toBe(false);
    expect(
      plan.hasRowBindings(
        selectedListProjection(productRepositoryReadSchema, ["brandName"]),
        "list",
      ),
    ).toBe(true);

    // With limiter cap 2, both real prefetches must start synchronously even when `machinery` is projected.
    const projection = selectedListProjection(productRepositoryReadSchema, [
      "machinery",
      "brandName",
      "unitPriceLabel",
    ]);
    const early = plan.prefetch(db, ["private-1"], projection);
    expect(started).toEqual(["A", "B"]);
    gateA.resolve(new Map([["private-1", "Synthetic Brand"]]));
    gateB.resolve(new Map([["private-1", "$1.00 / ea"]]));
    expect(
      await plan.read(
        db,
        [{ id: "private-1", shortcode: "PRD-4K7M" }],
        projection,
        undefined,
        "stored",
        early,
      ),
    ).toEqual([
      {
        id: "PRD-4K7M",
        machinery: null,
        brandName: "Synthetic Brand",
        unitPriceLabel: "$1.00 / ea",
      },
    ]);
  });

  it("batches multiple FK lookup targets into one UNION ALL query and skips titles when only shortcodes are projected", async () => {
    const executed: Array<{ text: string; values: unknown[] }> = [];

    type ShipmentRow = {
      id: string;
      shortcode: string;
      purchaseId: string | null;
      carrierId: string | null;
    };
    const plan = listReadPlan<ShipmentRow>(shipmentRepositoryReadSchema, {
      references: {
        purchaseId: { kind: "lookup", missing: "null", includeDeleted: true },
        carrierId: { kind: "lookup", missing: "null", includeDeleted: true },
      },
    });
    const rows: ShipmentRow[] = [
      {
        id: "ship-uuid-1",
        shortcode: "SHIP-4K7M",
        purchaseId: "pur-uuid-1",
        carrierId: "ven-uuid-1",
      },
      {
        id: "ship-uuid-2",
        shortcode: "SHIP-8R2T",
        purchaseId: null,
        carrierId: null,
      },
    ];

    // 1. Shortcode-only projection across 2 target tables: ONE UNION ALL query, zero title() lookups.
    const bindingSpy = vi.spyOn(readBoundary, "repositoryReadBinding");
    const fixtureByTable: Record<
      string,
      {
        id: string;
        shortcode: string;
        name: string | null;
        emoji: string | null;
      }
    > = {
      '"Purchase"': {
        id: "pur-uuid-1",
        shortcode: "PUR-4K7M",
        name: null,
        emoji: null,
      },
      '"Vendor"': {
        id: "ven-uuid-1",
        shortcode: "VEN-4K7M",
        name: null,
        emoji: null,
      },
    };
    const dynamicPool = {
      query: async (config: { text: string; values?: unknown[] }) => {
        executed.push({ text: config.text, values: config.values ?? [] });
        const branches = config.text.split(" UNION ALL ");
        const rowsOut = branches.flatMap((branch, bucket) => {
          const entry = Object.entries(fixtureByTable).find(([tableName]) =>
            branch.includes(`FROM ${tableName}`),
          );
          return entry ? [{ bucket, ...entry[1] }] : [];
        });
        return { rows: rowsOut, rowCount: rowsOut.length };
      },
    };
    const dynamicClient = drizzle({ client: dynamicPool as never });
    const dynamicDb: Database = createDatabase(() => ({
      client: dynamicClient,
      withConnection: (fn) => fn(dynamicClient),
    }));
    const codesOnly = selectedListProjection(shipmentRepositoryReadSchema, [
      "purchaseId",
      "carrierId",
    ]);
    const codeResult = await plan.read(dynamicDb, rows, codesOnly);
    expect(executed).toHaveLength(1);
    expect(executed[0]!.text).toContain("UNION ALL");
    expect(bindingSpy).not.toHaveBeenCalled();
    expect(codeResult).toEqual([
      {
        id: "SHIP-4K7M",
        purchaseId: "PUR-4K7M",
        carrierId: "VEN-4K7M",
      },
      {
        id: "SHIP-8R2T",
        purchaseId: null,
        carrierId: null,
      },
    ]);

    // 2. All-null FKs execute zero DB queries.
    executed.length = 0;
    const allNullResult = await plan.read(dynamicDb, [rows[1]!], codesOnly);
    expect(executed).toHaveLength(0);
    expect(allNullResult).toEqual([
      {
        id: "SHIP-8R2T",
        purchaseId: null,
        carrierId: null,
      },
    ]);

    bindingSpy.mockRestore();
  });
});
