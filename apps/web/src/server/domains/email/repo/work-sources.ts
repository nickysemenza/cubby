import { emailFiltersSchema } from "@cubby/schemas/email";
import { and, sql } from "drizzle-orm";

import { householdDaySql } from "~/server/db/helpers/query";
import { email } from "~/server/db/schema";
import { emailScaffold } from "~/server/domains/email/repo/email";
import { historyHeldEmailSql } from "~/server/domains/email/repo/email-sql";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
  selectPublishedQualityWork,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const declaration = gapDeclaration("email", "dynamic");

/** Mail import owns Email quality and reads the retained source under mailbox authority. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    preserveReason: true,
    executors: ["external"],
    candidates: async (db, scope) => {
      if (!scope.record)
        return selectPublishedQualityWork(
          db,
          "email",
          declaration,
          email,
          {
            entity: "email",
            executor: sql`${"external"}`,
            id: sql`${email.shortcode}`,
            name: sql`coalesce("Email".subject, 'Email')`,
            owners: sql`ARRAY["Email"."ledgerPartyId"]`,
            exclusiveOwner: sql`"Email"."ledgerPartyId"`,
            date: householdDaySql(sql`"Email"."receivedAt"`),
          },
          {
            eligible: sql`NOT ${historyHeldEmailSql()}`,
          },
        );
      const readGap = gapPublicationRead({ scope, entity: "email" });
      if (!readGap) return null;
      const baseWhere = await emailScaffold.prepareWhere(
        db,
        emailFiltersSchema.parse(readGap.filters),
      );
      return selectWorkGapCandidates(db, declaration, {
        table: email,
        readGap,
        reason: "Waiting for mail import or retained source evidence.",
        where: and(
          baseWhere,
          recordScope(scope, sql`${email.shortcode}`),
          sql`NOT ${historyHeldEmailSql()}`,
        ),
        columns: {
          entity: "email",
          executor: sql`${"external"}`,
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
        },
      });
    },
  },
];
