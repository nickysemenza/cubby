import type {
  EntityReportInput,
  EntityReportOut,
} from "@cubby/schemas/entity-report";
import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { SQL } from "drizzle-orm";
import type { z } from "zod";

import type { TimelineEntity } from "~/entity/generated/entity-timelines.gen";
import type { Database } from "~/server/db";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import type {
  EntityBindingSchemas,
  EntityKernelCoreBinding,
} from "~/server/entity-kernel/adapter";
import type { EntityKernelEntity } from "~/server/entity-kernel/contracts";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";
import type { ReportDependency } from "~/server/generic/entity-report/repo/dependency";
import type { EntityTimelineImplementation } from "~/server/generic/entity-timeline/service/contracts";

export type EntityReadSchemas = EntityBindingSchemas & {
  id: ParseableSchema<string>;
  filters: z.ZodObject;
};

export type LoadedKernelBinding<
  E extends EntityKernelEntity = EntityKernelEntity,
> = EntityKernelCoreBinding<E, EntityReadSchemas>;

type IsUnion<T, Copy = T> = T extends unknown
  ? [Copy] extends [T]
    ? false
    : true
  : never;

export type ResolvedEntityBinding<E extends EntityKernelEntity> =
  IsUnion<E> extends true ? LoadedKernelBinding<E> : EntityKernelCoreBinding<E>;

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
    readonly load: () => Promise<EntityKernelCoreBinding<E>>;
    readonly reports?: () => Promise<EntityReportBindingRecord>;
  };
};

export type EntityTimelineLoaders = {
  readonly [E in TimelineEntity]?: () => Promise<
    EntityTimelineImplementation<E>
  >;
};

export type EntityReadBindingEntry = Readonly<{
  load: () => Promise<LoadedKernelBinding>;
  title: () => SQL | undefined | Promise<SQL | undefined>;
  fieldReads: (
    db: RepositoryQueryInput,
    codes: readonly string[],
    keys?: readonly string[],
  ) => Promise<PageFieldReadContexts>;
}>;
