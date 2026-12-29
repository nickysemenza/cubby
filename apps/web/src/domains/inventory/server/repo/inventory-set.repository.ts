import {
  inventorySetSchemaBindings,
  inventorySetRepositoryReadSchema,
} from "~/entity/generated/entity-schema-bindings.inventorySet.gen";
import { inventorySet } from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { listScaffold } from "~/server/generic/list/repo/list";

export const inventorySetRepository = defineRepository("inventorySet", {
  schemas: inventorySetSchemaBindings,
  scaffold: listScaffold("inventorySet", inventorySet, {
    readSchema: inventorySetRepositoryReadSchema,
  }),
});
