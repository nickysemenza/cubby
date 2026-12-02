import { todayContract } from "~/contracts/today.contract";
import { readTodayNeedsYou } from "~/server/domains/today/service/today-report";
import { createAppError } from "~/server/errors/app-error";
import { workReadTransaction } from "~/server/generic/work-queue/repo/work-read-transaction";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export const todayHandlers = implementOperationDomain(todayContract, {
  needsYou: (context, input) =>
    workReadTransaction(context.db, async (db) => {
      const member = await context.currentParty(db);
      // The report is one member's: the work-queue fence routes private
      // diagnostics by owner, so an agent or Run has no Today of its own.
      if (!member || context.actorContext.runId)
        throw createAppError(
          "HOUSEHOLD_MEMBER_REQUIRED",
          "Today is read by a signed-in household member.",
        );
      return readTodayNeedsYou({
        db,
        memberPartyId: member.id,
        input,
      });
    }),
});
