import { entityFieldModels } from "@cubby/schemas/entity-fields";
import type { AnyColumn } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import type {
  EntitySchemaBindingEntity,
  EntitySchemaBindingMap,
} from "~/server/generated/entity-bindings.gen";
import { listScaffold } from "~/server/generic/list/repo/list";
import { storedSearchRead } from "~/server/generic/search/repo/search-read-port";

import { asActor, createEntityCrud, defineRepository } from "./repository";

type DefaultRepositoryTable = PgTable & {
  id: AnyColumn;
  shortcode: AnyColumn;
  createdAt: AnyColumn;
  updatedAt?: AnyColumn;
  deletedAt: AnyColumn;
};

type SearchReadPort = NonNullable<
  NonNullable<Parameters<typeof listScaffold>[2]["read"]>["search"]
>;

type DefaultRepositoryWrites = Readonly<{
  create?: (
    db: Database | DrizzleTransaction,
    input: never,
  ) => Promise<Record<string, unknown>>;
  update?: (
    db: Database | DrizzleTransaction,
    code: never,
    input: never,
  ) => Promise<{ id: string; data: Record<string, unknown> }>;
}>;

/** Build one declaration-only entity's default kernel repository from data-only generated refs. */
export function createDefaultEntityRepository<
  const E extends EntitySchemaBindingEntity,
  const TTable extends DefaultRepositoryTable,
>(spec: {
  readonly entity: E;
  readonly table: TTable;
  readonly schemas: EntitySchemaBindingMap[E];
  readonly readSchema: Parameters<typeof listScaffold>[2]["readSchema"];
  readonly search: SearchReadPort | null;
  readonly searchFields: Readonly<{
    titleKey: string;
    keywordKeys: readonly string[];
  }> | null;
  readonly actions: Readonly<{ create: boolean; update: boolean }>;
  readonly writes: DefaultRepositoryWrites | null;
}) {
  // SAFETY: Drizzle PgTable objects expose column objects by JS property name at runtime.
  const tableColumns = spec.table as unknown as Record<string, AnyColumn>;
  const search: SearchReadPort | undefined =
    spec.search ??
    (spec.searchFields
      ? storedSearchRead({
          // SAFETY: the generator only emits `searchFields` for searchable entities.
          entity: spec.entity as Parameters<
            typeof storedSearchRead
          >[0]["entity"],
          table: spec.table,
          title: tableColumns[spec.searchFields.titleKey]!,
          keywords: spec.searchFields.keywordKeys.map(
            (key) => tableColumns[key]!,
          ),
        })
      : undefined);
  const scaffold = listScaffold(spec.entity, spec.table, {
    readSchema: spec.readSchema,
    read: { media: true, ...(search ? { search } : {}) },
  });
  const writable = spec.actions.create || spec.actions.update;
  if (!writable) {
    return defineRepository(spec.entity, {
      schemas: spec.schemas,
      scaffold,
    });
  }
  // SAFETY: default repositories only exist for auditable, ordinary-write entities.
  const crud = createEntityCrud({
    entity: spec.entity,
    table: spec.table,
    scaffold,
    output: spec.schemas.repositoryOutput,
    toUpdate: (data: Record<string, unknown>) => data as never,
    auditUpdateFields: [...entityFieldModels[spec.entity].audit],
  } as never);
  // SAFETY: `defineRepository` receives the entity-matched schemas, scaffold, and generated CRUD writers.
  return defineRepository(spec.entity, {
    schemas: spec.schemas,
    scaffold,
    ...(spec.actions.create && spec.writes?.create
      ? {
          create: asActor(
            // SAFETY: `spec.writes.create` is compiled from `spec.entity`'s create schema.
            crud.createWriter(
              // SAFETY: writer input matches `spec.schemas.createInput`.
              spec.writes.create as never,
              (output, entityId) => ({ output, entityId }),
            ) as never,
          ),
        }
      : {}),
    ...(spec.actions.update && spec.writes?.update
      ? {
          update: asActor(
            // SAFETY: `spec.writes.update` is compiled from `spec.entity`'s update schema.
            crud.updateWriter(
              // SAFETY: writer input matches `spec.schemas.updateInput`.
              spec.writes.update as never,
              (output, entityId) => ({ output, entityId }),
            ) as never,
          ),
        }
      : {}),
  } as never);
}
