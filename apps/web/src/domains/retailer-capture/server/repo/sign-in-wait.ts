import {
  browserCommandObservation,
  browserCommandStatus,
  purchaseRepairRunInput,
} from "@cubby/schemas/browser-repair";
import { purchaseShortcode } from "@cubby/schemas/identifier-fields";
import type { RunId } from "@cubby/schemas/identifiers";
import { runPurpose, runStatus, runTrigger } from "@cubby/schemas/run-fields";
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run, vendor } from "~/server/db/schema";

import { currentRepairTarget } from "./purchase-scope";

const { enum: read } = browserCommandObservation.shape.kind;
const DAY_MS = 24 * 60 * 60_000;

/** What a Run is about. A later one about the same takes over. */
const targetOf = (input: SQLWrapper) =>
  sql`coalesce(${input}->>'purchaseShortcode', ${input}->>'vendorAccountShortcode',
    ${input}->>'productShortcode')`;

/**
 * The sign-in or bot check at which an ended Run stopped, while that still
 * keeps it from its page. Its member started the Run, did not stop it or skip
 * the question, and has not started another about the same. A Run that went on
 * after a sign-in asks for no second one, so a store that lets nobody in
 * cannot start Runs in a circle.
 */
export async function readSignInWait(db: Database, runId: RunId) {
  const later = alias(run, "later");
  const page = alias(browserAgentCommand, "page");
  const [stop] = await repositoryQueries(db)
    .select({
      id: browserAgentCommand.id,
      url: browserAgentCommand.url,
      reason: browserAgentCommand.errorCode,
      stoppedAt: browserAgentCommand.completedAt,
      store: vendor.name,
      browser: browserCompanionGrant.deviceLabel,
      memberPartyId: run.ledgerPartyId,
      vendorId: run.vendorId,
      vendorAccountId: run.vendorAccountId,
      notes: run.notes,
      input: run.input,
    })
    .from(run)
    .innerJoin(browserAgentCommand, eq(browserAgentCommand.runId, run.id))
    .leftJoin(vendor, eq(vendor.id, run.vendorId))
    .leftJoin(
      browserCompanionGrant,
      eq(browserCompanionGrant.id, browserAgentCommand.targetGrantId),
    )
    .where(
      and(
        eq(run.id, runId),
        notDeleted(run),
        isNull(run.retiredAt),
        isNull(run.predecessorRunId),
        eq(run.purpose, runPurpose.enum.purchase_repair),
        eq(run.trigger, runTrigger.enum.manual),
        inArray(run.status, [runStatus.enum.completed, runStatus.enum.failed]),
        gt(run.endedAt, new Date(Date.now() - DAY_MS)),
        sql`${run.input}->'signInSkipped' IS NULL`,
        currentRepairTarget(),
        inArray(browserAgentCommand.errorCode, ["login_required", "captcha"]),
        sql`NOT EXISTS (SELECT 1 FROM ${browserAgentCommand} page
          WHERE ${page.runId} = ${run.id} AND ${page.status} = ${browserCommandStatus.enum.completed}
            AND (${page.expectedHost} = ${browserAgentCommand.expectedHost}
                AND ${page.completedAt} > ${browserAgentCommand.completedAt}
              OR ${run.input}->>'purchaseShortcode' IS NOT NULL
                AND ${page.observation}->>'kind' = ${read.order}
                AND ${page.observation}->'incomplete' IS NULL))`,
        sql`NOT EXISTS (SELECT 1 FROM ${run} later
          WHERE ${notDeleted("later")} AND ${eq(later.purpose, run.purpose)}
            AND ${eq(later.trigger, runTrigger.enum.manual)}
            AND ${later.ledgerPartyId} = ${run.ledgerPartyId}
            AND ${later.createdAt} > ${run.createdAt}
            AND ${targetOf(later.input)} = ${targetOf(run.input)})`,
      ),
    )
    .orderBy(desc(browserAgentCommand.completedAt))
    .limit(1);
  const input = purchaseRepairRunInput.safeParse(stop?.input).data;
  if (!stop?.memberPartyId || !input || input.targetKind === "saved_page")
    return null;
  return {
    ...stop,
    // A Product's Run may read any store that lists it.
    store:
      (input.targetKind !== "product" && stop.store) ||
      new URL(stop.url).hostname,
    memberPartyId: stop.memberPartyId,
    input,
    kind:
      stop.reason === "captcha" ? ("captcha" as const) : ("sign_in" as const),
    purchase: purchaseShortcode.safeParse(
      "purchaseShortcode" in input ? input.purchaseShortcode : null,
    ).data,
  };
}
