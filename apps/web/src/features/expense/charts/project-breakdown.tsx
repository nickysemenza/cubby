import type { ExpenseProjectAggregate } from "@cubby/schemas/project";
import { BuildingsIcon } from "@phosphor-icons/react/dist/csr/Buildings";
import { useMemo } from "react";

import {
  RecordChartLabel,
  RecordChartTick,
  useRecordEmojiById,
} from "~/entity/components/record-mark";
import { RankedBarBreakdown } from "~/ui/data-ink/kit";

/**
 * Net spend by project — sourced from `expense.analytics`'s `byProject`
 * aggregate. Top 12 by absolute net so a household with many small/finished
 * projects doesn't produce an unreadably tall bar list; inbox expenses
 * (`projectId: null`) are already excluded server-side (see
 * `repo/expense/analytics.ts`'s inner join).
 */
export function ProjectBreakdown({
  byProject,
}: {
  byProject: ExpenseProjectAggregate[];
}) {
  const { emojiById } = useRecordEmojiById("project");
  const identityById = useMemo(
    () =>
      new Map<string, { name: string; emoji: string | null }>(
        byProject.map((row) => [
          row.projectId,
          {
            name: row.projectName,
            emoji: emojiById.get(row.projectId) ?? null,
          },
        ]),
      ),
    [byProject, emojiById],
  );

  return (
    <RankedBarBreakdown
      data={byProject}
      valueKey="net"
      labelKey="projectName"
      idKey="projectId"
      margin={{ top: 10, right: 40, bottom: 40, left: 180 }}
      renderTick={(tick) => (
        <RecordChartTick
          entity="project"
          {...tick}
          identityById={identityById}
        />
      )}
      renderLabel={(row) => (
        <RecordChartLabel
          entity="project"
          identity={
            identityById.get(row.projectId) ?? {
              name: row.projectName,
              emoji: null,
            }
          }
        />
      )}
      emptyIcon={BuildingsIcon}
      emptyTitle="No project-linked expenses."
    />
  );
}
