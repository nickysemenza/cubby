import { expenseFiltersSchema } from "@cubby/schemas/project";
import { sql } from "drizzle-orm";

import { outer } from "~/server/db/helpers/related";
import { expense as table } from "~/server/db/schema";
import { expenseScaffold } from "~/server/domains/expense/repo/lookup";
import { expenseWorkFacts } from "~/server/domains/expense/repo/work-facts";
import { workExpenseOwners } from "~/server/domains/expense/repo/work-owners";
import { workAcceptedOrderOwners } from "~/server/domains/purchase/repo/work-owners";
import { entityProblemSources } from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

export const expenseWorkSources = (): WorkSource[] => [
  ...entityProblemSources("expense", {
    table,
    ctes: [workAcceptedOrderOwners],
    columns: {
      name: sql`"Expense".name`,
      owners: workExpenseOwners(outer(table.id)),
      ...expenseWorkFacts(),
      shared: false,
    },
    scaffold: expenseScaffold,
    parseFilters: expenseFiltersSchema.parse,
  }),
];
