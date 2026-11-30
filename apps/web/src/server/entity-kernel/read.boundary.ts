import type { Entity } from "@cubby/schemas/entity";
import type { SQL } from "drizzle-orm";

import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import type { PageFieldReadContexts } from "~/server/generic/derived/repo/read-context";

/** Declaration boundary: repository compilers do not follow the domain loader graph. */
export async function repositoryReadBinding(entity: Entity): Promise<{
  title: () => SQL | undefined | Promise<SQL | undefined>;
  suggestionInputSql: (
    keys: readonly string[],
  ) => Promise<readonly [string, SQL][]>;
  fieldReads: (
    db: RepositoryQueryInput,
    codes: readonly string[],
    keys?: readonly string[],
  ) => Promise<PageFieldReadContexts>;
}> {
  const bindings =
    await import("~/server/generated/entity-kernel-bindings.gen");
  const binding = bindings.repositoryReadBinding(entity);
  return {
    ...binding,
    suggestionInputSql: async (keys) => {
      const {
        repository: { scaffold },
      } = await binding.load();
      return (scaffold?.fencedSuggestionInputs ?? [])
        .filter((key) => keys.includes(key))
        .map((key) => {
          const value = scaffold?.valueSql(key);
          if (!value)
            throw new Error(`No suggestion input SQL for ${entity}.${key}`);
          return [key, value];
        });
    },
  };
}
