import { and, eq, isNull, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { plant, planting } from "~/server/db/schema";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";

export const plantingStartWorkSource = recordWorkSource({
  id: "planting-missing-start",
  entity: "planting",
  family: "execution",
  executor: "human",
  inputLabel: "Growing plantings with no start date",
  reason:
    "Record when this planting was sown or transplanted to anchor its growing timeline.",
  read: () => ({
    from: sql`${planting} JOIN ${plant} ON ${plant.id} = ${planting.plantId} AND ${notDeleted(plant)}`,
    eligible: and(
      notDeleted(planting),
      eq(planting.status, "growing"),
      isNull(planting.sowedOn),
      isNull(planting.transplantedOn),
    ),
    columns: {
      id: sql`${planting.shortcode}`,
      name: sql`${plant.name}`,
      shared: true,
    },
  }),
});
