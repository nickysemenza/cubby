import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { startCatalogSyncLifecycle } from "~/lib/catalog-sync/catalog-sync-runtime";
import { useHydrated } from "~/lib/hooks/use-hydrated";

import { subscribeDatabaseChanges } from "./database-changes";

export function useDatabaseChanges() {
  const client = useQueryClient();
  const hydrated = useHydrated();
  useEffect(() => {
    if (!hydrated) return;
    const stopDoorbell = subscribeDatabaseChanges(client);
    const stopCatalogSync = startCatalogSyncLifecycle();
    return () => {
      stopCatalogSync();
      stopDoorbell();
    };
  }, [client, hydrated]);
}
