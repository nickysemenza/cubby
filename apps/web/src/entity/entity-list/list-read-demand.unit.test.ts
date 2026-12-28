import { describe, expect, it } from "vite-plus/test";

import { metadataQueryClient } from "#web/tests/entity-metadata.ts";
import { expenseListReadProjection } from "~/domains/expense/ui/list-read";
import { imageListReadProjection } from "~/domains/image/ui/list-read";
import { ingredientListReadProjection } from "~/domains/ingredient/ui/list-read";
import { inventoryListReadProjection } from "~/domains/inventory/ui/list-read";
import { locationListReadProjection } from "~/domains/location/ui/list-read";
import { mealListReadProjection } from "~/domains/meal/ui/list-read";
import { entityMetadata } from "~/entity/metadata";
import { listEntities } from "~/entity/model/list-contracts";
import { ENTITY_REPOSITORY_READ_SCHEMAS } from "~/server/generated/entity-bindings.gen";

import { declaredListReadProjection } from "./list-read-demand";

describe("list read demand projections", () => {
  it("requests only declared repository read fields across every entity and specialist projection", async () => {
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
      const schemaShape = ENTITY_REPOSITORY_READ_SCHEMAS[entity].schema.shape;
      for (const visible of [
        undefined,
        { ...visibility, children: true, inventoryEntries: true },
      ]) {
        const demand = (projections.get(entity) ?? declaredListReadProjection)(
          client,
          entity,
          visible,
        );
        for (const field of demand) {
          expect(
            field in schemaShape,
            `Unknown list field: ${entity}.${field}`,
          ).toBe(true);
        }
      }
    }
  });
});
