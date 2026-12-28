import type { ReportSlot } from "@cubby/schemas/entity-report";
import { useQuery } from "@tanstack/react-query";

import { usePageReport } from "~/entity/entity-detail/page/page-loads-context";
import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";

/**
 * One of the Run's declared reports, as blocks. A record page already read
 * and polls it with the others it declares; outside a page it reads its own.
 */
export function useRunReport(slot: ReportSlot, id: string) {
  const shared = usePageReport(slot);
  const own = useQuery({
    ...entityReport.get.queryOptions({ slot, scope: { kind: "record", id } }),
    enabled: shared === undefined,
  });
  if (shared)
    return {
      isPending: shared.isPending,
      error: shared.isError ? shared.error : null,
      blocks: shared.report?.blocks ?? [],
      refetch: shared.refetch,
    };
  return {
    isPending: own.isPending,
    error: own.error,
    blocks: own.data?.blocks ?? [],
    refetch: () => void own.refetch(),
  };
}
