import { emailFiltersSchema } from "@cubby/schemas/email";
import {
  gapWorkClass,
  kernelGapKind,
  memberHoldKind,
} from "@cubby/schemas/kernel/stage";
import { workExecutor } from "@cubby/schemas/work-queue";
import { and, sql } from "drizzle-orm";

import { householdDaySql } from "~/server/db/helpers/query";
import { email } from "~/server/db/schema";
import { emailScaffold } from "~/server/domains/email/repo/email";
import {
  gapDeclaration,
  gapPublicationRead,
  recordScope,
  selectWorkGapCandidates,
} from "~/server/generic/work-queue/repo/work-declarations";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

import { emailImportWorkSql, RESEARCH_REASON } from "./import-work";

const declaration = gapDeclaration("email", "dynamic");
const { agent, automatic } = workExecutor.enum;

/** A typed purchaser or Purchase-link question offers an identity decision. */
const importGap: WorkSource = {
  id: "email:import-gap",
  preserveReason: true,
  family: "email",
  executor: "dynamic",
  entity: "email",
  link: { kind: "record" },
  reasons: [{ key: "email:import-gap", label: RESEARCH_REASON }],
  candidates: async (db, scope) => {
    const work = sql`(${emailImportWorkSql()}) mail_gap`;
    const reason = sql`mail_gap.reason`;
    return {
      query: selectWorkCandidates(db, importGap, {
        entity: "email",
        id: sql`mail_gap.shortcode`,
        name: sql`mail_gap.name`,
        owners: sql`ARRAY[mail_gap.party]`,
        exclusiveOwner: sql`mail_gap.party`,
        date: householdDaySql(sql`mail_gap.received`),
        executor: sql`mail_gap.executor`,
        reason,
        cause: sql`jsonb_build_object('reconciler',${importGap.id}::text,'gapKind',${kernelGapKind.enum.decision}::text,
          'workClass',mail_gap.class,'holdKind',CASE WHEN mail_gap.class=${gapWorkClass.enum.member_hold} THEN ${memberHoldKind.enum.identity_ambiguity}::text END,'since',mail_gap.since)`,
        reasonKeys: [importGap.id],
      })
        .from(work)
        .where(recordScope(scope, sql`mail_gap.shortcode`)),
    };
  },
};
/** Email quality gaps never need the member; import and preview gaps close
 * through background Mail import. */
export const emailWorkSources: WorkSource[] = [
  {
    ...declaration,
    candidates: async (db, scope) => {
      const readGap = gapPublicationRead({ scope, entity: "email" });
      if (!readGap) return null;
      const baseWhere = await emailScaffold.prepareWhere(
        db,
        emailFiltersSchema.parse(readGap.filters),
      );
      return selectWorkGapCandidates(db, declaration, {
        table: email,
        readGap,
        where: and(baseWhere, recordScope(scope, sql`${email.shortcode}`)),
        columns: {
          entity: "email",
          id: sql`${email.shortcode}`,
          name: sql`coalesce("Email".subject, 'Email')`,
          owners: sql`ARRAY["Email"."ledgerPartyId"]`,
          exclusiveOwner: sql`"Email"."ledgerPartyId"`,
          date: householdDaySql(sql`"Email"."receivedAt"`),
          // Deciding relevance is reversible (a correction re-reads the
          // original), so uncertain or unpublished relevance and a missing
          // original are an agent's; import and preview gaps wait on Mail import.
          executor: sql`CASE
            WHEN ${readGap.missingInputs} THEN ${agent}
            WHEN ${readGap.failed("email_relevance_undecided")} THEN ${agent}
            WHEN ${readGap.failed("email_original_missing")} THEN ${agent}
            ELSE ${automatic} END`,
        },
      });
    },
  },
  importGap,
];
