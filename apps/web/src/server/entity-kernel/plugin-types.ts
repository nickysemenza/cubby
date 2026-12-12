import type {
  EntityReportInput,
  EntityReportOut,
} from "@cubby/schemas/entity-report";
import type { SQL } from "drizzle-orm";
import type { z } from "zod";

import type { Database } from "~/server/db";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import type {
  EntityBindingSchemas,
  EntityKernelCoreBinding,
} from "~/server/entity-kernel/adapter";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import type { ReportDependency } from "~/server/generic/entity-report/repo/dependency";
import type { EntityListScaffold } from "~/server/generic/list/repo/list";

type EntityReadSchemas = EntityBindingSchemas & {
  id: z.ZodType<string>;
  filters: z.ZodObject;
  detail: z.ZodObject;
};

export type LoadedKernelBinding = EntityKernelCoreBinding<
  EntityKernelEntity,
  EntityReadSchemas
>;

type EntityReportCollectionBuilder = (
  db: Database,
  input: EntityReportInput,
) => Promise<EntityReportOut>;

type EntityReportCollectionMap = Readonly<
  Record<`${string}.${string}`, EntityReportCollectionBuilder>
>;

export type EntityReportBindingRecord =
  | Readonly<Record<string, ReportDependency<EntityReportOut>>>
  | (Readonly<
      Record<
        string,
        ReportDependency<EntityReportOut> | EntityReportCollectionMap
      >
    > & {
      readonly collection: EntityReportCollectionMap;
    });

/**
 * Typed server plugin contract for one kernel entity. Loaded lazily through
 * `~/server/entity-kernel/plugins` so Worker startup and single-entity reads
 * never pull every domain repository or Drizzle table into their closure.
 */
export interface EntityServerPlugin<
  E extends EntityKernelEntity = EntityKernelEntity,
> {
  readonly entity: E;
  readonly binding: LoadedKernelBinding;
  readonly scaffold: EntityListScaffold;
}

/** Declare one entity's server plugin payload with compile-time shape validation. */
export function defineEntityServerPlugin<const E extends EntityKernelEntity>(
  plugin: EntityServerPlugin<E>,
): EntityServerPlugin<E> {
  return plugin;
}

export interface EntityServerPluginLoader<
  E extends EntityKernelEntity = EntityKernelEntity,
> {
  /** Static SQL for simple single-column titles; `null` defers to `scaffold.title()`. */
  readonly titleSql: string | null;
  /** Lazily load this entity's server plugin. */
  readonly load: () => Promise<EntityServerPlugin<E>>;
  /** Optional lazy loader for this entity's detail and collection report bindings. */
  readonly reports?: () => Promise<EntityReportBindingRecord>;
}

export type EntityReadBindingEntry = Readonly<{
  load: () => Promise<LoadedKernelBinding>;
  title: () => SQL | undefined | Promise<SQL | undefined>;
  fieldReads: (
    db: RepositoryQueryInput,
    codes: readonly string[],
    keys?: readonly string[],
  ) => Promise<PageFieldReadContexts>;
}>;
