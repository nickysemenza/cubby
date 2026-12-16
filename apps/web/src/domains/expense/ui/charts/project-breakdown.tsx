import type { ExpenseProjectAggregate } from "@cubby/schemas/project";
import { useMemo } from "react";

import {
  RecordChartLabel,
  useRecordEmojiById,
} from "~/entity/components/record-mark";
import { RankedBarBreakdown } from "~/ui/data-ink/kit";
import { BuildingIcon } from "~/ui/icons/building.gen";

/**
 * Net spend by project — sourced from `expense.analytics`'s `byProject`
 * aggregate. Top 12 by absolute net so a household with many small/finished
 * projects doesn't produce an unreadably tall bar list.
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
      margin={{ top: 10, right: 40, bottom: 32, left: 180 }}
      formatAxisLabel={(row) => {
        const emoji = identityById.get(row.projectId)?.emoji;
        return emoji ? `${emoji} ${row.projectName}` : row.projectName;
      }}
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
      emptyIcon={BuildingIcon}
      emptyTitle="No project-linked expenses."
    />
  );
}
