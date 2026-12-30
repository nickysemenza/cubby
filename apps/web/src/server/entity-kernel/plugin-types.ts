import type {
  EntityReportInput,
  EntityReportOut,
} from "@cubby/schemas/entity-report";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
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

export type EntityReadSchemas = EntityBindingSchemas & {
  id: ParseableSchema<string>;
  filters: z.ZodObject;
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

export type EntityRepositoryLoaders = {
  readonly [E in EntityKernelEntity]: {
    readonly titleSql: string | null;
    readonly load: () => Promise<LoadedKernelBinding>;
    /** Declared together (`ports.scaffold`): the read half, without writers. */
    readonly scaffold?: () => Promise<EntityListScaffold>;
    readonly schemas?: () => Promise<EntityReadSchemas>;
    readonly reports?: () => Promise<EntityReportBindingRecord>;
  };
};

export type EntityReadBindingEntry = Readonly<{
  load: () => Promise<LoadedKernelBinding>;
  scaffold: () => Promise<EntityListScaffold>;
  title: () => SQL | undefined | Promise<SQL | undefined>;
  fieldReads: (
    db: RepositoryQueryInput,
    codes: readonly string[],
    keys?: readonly string[],
  ) => Promise<PageFieldReadContexts>;
}>;
