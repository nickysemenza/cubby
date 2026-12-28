import type { ReportBlock, ReportSlot } from "@cubby/schemas/entity-report";
import { useQuery } from "@tanstack/react-query";

import { entityReport } from "~/integrations/tanstack-query/generated/domains/entityReport.gen";

import { usePageReport } from "./page-loads-context";

const NO_BLOCKS: readonly ReportBlock[] = [];

/**
 * One of a record's declared reports, as blocks. A record page already read
 * it with the others it declares, and polls a run's; outside a page it reads
 * its own. Blocks already loaded stay when a later read fails, so judge a
 * failure by `loaded` before replacing them with it.
 */
export function useRecordReport(slot: ReportSlot, id: string) {
  const shared = usePageReport(slot);
  const own = useQuery({
    ...entityReport.get.queryOptions({ slot, scope: { kind: "record", id } }),
    enabled: shared === undefined,
  });
  if (shared)
    return {
      isPending: shared.isPending,
      error: shared.isError ? shared.error : null,
      loaded: shared.report !== undefined,
      blocks: shared.report?.blocks ?? NO_BLOCKS,
      refetch: shared.refetch,
    };
  return {
    isPending: own.isPending,
    error: own.error,
    loaded: own.data !== undefined,
    blocks: own.data?.blocks ?? NO_BLOCKS,
    refetch: () => void own.refetch(),
  };
}
