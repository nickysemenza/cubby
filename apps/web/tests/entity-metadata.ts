import { entityKeys } from "@cubby/schemas/entity-roster";
import { QueryClient } from "@tanstack/react-query";

import { loadEntityMetadata } from "#web/entity-kernel-metadata-boundary";
import { entityMetadataQueryOptions } from "~/entity/metadata";

/** Compiler declarations only: no household records, database, or HTTP request. */
export async function metadataQueryClient() {
  const queryClient = new QueryClient();
  await Promise.all(
    entityKeys.map(async (entity) => {
      queryClient.setQueryData(
        entityMetadataQueryOptions(entity).queryKey,
        await loadEntityMetadata(entity),
      );
    }),
  );
  return queryClient;
}
