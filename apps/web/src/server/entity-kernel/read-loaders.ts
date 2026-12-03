import type { Entity } from "@cubby/schemas/entity";
import type {
  EntityReportInput,
  EntityReportOut,
} from "@cubby/schemas/entity-report";
import { sql, type SQL } from "drizzle-orm";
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

type LoadedKernelBinding = EntityKernelCoreBinding<
  EntityKernelEntity,
  EntityReadSchemas
>;

type ReadBindingModule = Readonly<{
  readBinding: Readonly<{
    binding: LoadedKernelBinding;
    scaffold: EntityListScaffold;
  }>;
}>;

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

type ReportBindingModule = Readonly<{
  reportBindings: EntityReportBindingRecord;
}>;

// Relative template imports, not `import.meta.glob`: Playwright fixtures load
// these modules directly under Node, and Vite still splits one chunk per entity.
export type EntityReadBindingEntry = Readonly<{
  load: () => Promise<LoadedKernelBinding>;
  title: () => SQL | undefined | Promise<SQL | undefined>;
  fieldReads: (
    db: RepositoryQueryInput,
    codes: readonly string[],
    keys?: readonly string[],
  ) => Promise<PageFieldReadContexts>;
}>;

/** Build lazy per-entity repository read bindings from data-only generated title specs. */
export function buildEntityReadBindingLookup(
  titleSqlByEntity: Readonly<Record<string, string | null>>,
): (entity: Entity) => EntityReadBindingEntry {
  const entries = new Map<string, EntityReadBindingEntry>();
  for (const [entity, titleSql] of Object.entries(titleSqlByEntity)) {
    const loadModule = async (): Promise<ReadBindingModule["readBinding"]> => {
      const module: ReadBindingModule = await import(
        `../generated/entity-read-binding.${entity}.gen.ts`
      );
      return module.readBinding;
    };
    entries.set(entity, {
      load: () => loadModule().then(({ binding }) => binding),
      title:
        titleSql === null
          ? async () => (await loadModule()).scaffold.title()
          : () => sql.raw(titleSql),
      fieldReads: async (db, codes, keys) =>
        (await loadModule()).scaffold.fieldReads(db, codes, keys),
    });
  }
  return (entity: Entity) => {
    const binding = entries.get(entity);
    if (!binding) throw new Error(`No repository read binding for ${entity}`);
    return binding;
  };
}

/** Build lazy per-entity report binding loaders from data-only generated module paths. */
export function buildEntityReportBindings<
  const Paths extends Readonly<Record<string, string>>,
>(
  paths: Paths,
): Readonly<Record<keyof Paths, () => Promise<EntityReportBindingRecord>>> {
  const entries = Object.entries(paths).map(([entity, path]) => {
    const match = /^\.\.\/domains\/([^/]+)\/repo\/report-bindings\.ts$/.exec(
      path,
    );
    if (!match)
      throw new Error(`Invalid report binding path for ${entity}: ${path}`);
    const [, domain] = match;
    return [
      entity,
      async (): Promise<EntityReportBindingRecord> => {
        const module: ReportBindingModule = await import(
          `../domains/${domain}/repo/report-bindings.ts`
        );
        return module.reportBindings;
      },
    ];
  });
  // SAFETY: keys match `keyof Paths` one-for-one.
  return Object.fromEntries(entries) as Readonly<
    Record<keyof Paths, () => Promise<EntityReportBindingRecord>>
  >;
}
