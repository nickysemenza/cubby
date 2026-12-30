import { useQueryClient } from "@tanstack/react-query";

import { ripple } from "~/integrations/tanstack-query/cache-tags";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";

/**
 * Explicit refresh for inventory workflows that do not use the entity command.
 */
export function useInventoryInvalidation() {
  const queryClient = useQueryClient();

  return () => {
    void invalidateOperationTags(queryClient, ripple.inventory);
  };
}
