import { and, eq, lt, sql } from "drizzle-orm";

import { householdLocalDate } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { project } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

export const overdueProjectWorkSource = recordWorkSource({
  id: "project-missed-end",
  entity: "project",
  family: "execution",
  executor: "human",
  inputLabel: "Projects past their committed end date",
  reason: "Review the project and update its status or committed end date.",
  read: () => ({
    from: project,
    eligible: and(
      notDeleted(project),
      eq(project.status, "in_progress"),
      lt(project.endDate, householdLocalDate()),
    ),
    columns: {
      id: sql`${project.shortcode}`,
      name: sql`${project.name}`,
      date: sql`${project.endDate}`,
      shared: true,
    },
  }),
});
