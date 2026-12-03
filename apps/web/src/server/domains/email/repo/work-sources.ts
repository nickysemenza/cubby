import { emailFiltersSchema } from "@cubby/schemas/email";
import { and, sql } from "drizzle-orm";

import { householdDaySql } from "~/server/db/helpers/query";
import { email } from "~/server/db/schema";
import { emailScaffold } from "~/server/domains/email/repo/email";
import { historyHeldEmailSql } from "~/server/domains/email/repo/email-sql";
import { cohortMailClassificationAvailable } from "~/server/domains/purchase-import/repo/gmail/session-classification-read";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
  selectPublishedQualityWork,
} from "~/server/generic/work-queue/repo/work-declarations";
import type { WorkSource } from "~/server/generic/work-queue/repo/work-source";

const declaration = gapDeclaration("email", "dynamic");
const relevance = "email_relevance_undecided";
const route = (relevance: ReturnType<typeof sql>) =>
  sql`CASE WHEN ${relevance} AND ${cohortMailClassificationAvailable()}
    THEN ${"agent"} ELSE ${"external"} END`;

/** Mail import owns Email quality and reads the retained source under mailbox authority. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    preserveReason: true,
    executors: ["agent", "external"],
    candidates: async (db, scope) => {
      if (!scope.record)
        return selectPublishedQualityWork(
          db,
          "email",
          declaration,
          email,
          {
            entity: "email",
            executor: route(
              sql`${relevance} = ANY(published.keys) AND NOT (${"email_original_missing"} = ANY(published.keys))`,
            ),
            id: sql`${email.shortcode}`,
            name: sql`coalesce("Email".subject, 'Email')`,
            owners: sql`ARRAY["Email"."ledgerPartyId"]`,
            exclusiveOwner: sql`"Email"."ledgerPartyId"`,
            date: householdDaySql(sql`"Email"."receivedAt"`),
          },
          {
            eligible: sql`NOT ${historyHeldEmailSql()}`,
            agentCheck: scope.view === "agent" ? relevance : undefined,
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
          executor: route(
            sql`${readGap.failed(relevance)} AND NOT ${readGap.failed("email_original_missing")}`,
          ),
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
