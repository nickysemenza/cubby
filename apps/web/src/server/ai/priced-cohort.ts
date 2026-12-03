import type { RunId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { readAiBudget } from "~/server/ai/budget";
import type { Database } from "~/server/db/database";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { decision } from "~/server/db/kernel-schema";

import { aiBudgetWindow } from "./budget-window";
import { pricedCohort } from "./policy/priced-cohort";

const field = "automaticSpendReservation";

/** Called under the household write gate. A receipt consumes the cohort allowance even if delivery is uncertain. */
export async function reservePricedCohort(
  db: Database,
  basis: string,
  maximumUsd: number,
  approved?: { runId?: RunId },
  cohortRunId?: RunId,
) {
  const price = pricedCohort(maximumUsd);
  if (price.kind === "unknown" || (price.kind === "member" && !approved))
    throw new Error(
      "Automatic spending needs a priced batch below one dollar.",
    );
  const q = getDb(db);
  const subject = `priced-cohort:${basis}`;
  const [seen] = await q
    .select({ id: decision.id })
    .from(decision)
    .where(
      and(
        eq(decision.subject, subject),
        eq(decision.slot, field),
        eq(decision.actorKind, "system"),
      ),
    )
    .limit(1);
  if (seen) return "consumed" as const;
  const budget = await readAiBudget(db, new Date(), true);
  if (
    !approved &&
    (await automaticCohortReservedMicros(db, budget.windowStart)) +
      price.micros >=
      1_000_000
  )
    return "approval" as const;
  const allowanceUsd = approved?.runId
    ? ((await (
        await import("./funding")
      ).readPaidAllowance(db, approved.runId)) ?? 0)
    : 0;
  if (
    price.micros >
    Math.floor(
      (budget.paid.limitUsd + allowanceUsd - budget.paid.spentUsd) * 1_000_000 +
        1e-7,
    )
  )
    return "budget" as const;
  await q.insert(decision).values({
    channel: "assignment",
    kind: "set",
    actorKind: "system",
    subject,
    slot: field,
    field,
    other: `funding-window:${budget.windowStart}`,
    value: {
      micros: price.micros,
      windowStart: budget.windowStart,
      authorization: approved ? "member" : "automatic",
      ...(cohortRunId && { cohortRunId }),
    },
  });
  return "reserved" as const;
}

/** The cap covers every automatic reservation in one household funding window. */
export async function automaticCohortReservedMicros(
  db: import("~/server/db/repository-access.boundary").RepositoryQueryInput,
  windowStart: string,
) {
  const { repositoryQueries } =
    await import("~/server/db/repository-access.boundary");
  const {
    rows: [row],
  } = await repositoryQueries(db).execute<{ reserved: number }>(sql`
    SELECT coalesce(sum((value->>'micros')::bigint),0)::float8 AS reserved
    FROM "Decision" WHERE other=${"funding-window:" + windowStart}
      AND slot=${field} AND "actorKind"=${"system"} AND value->>'authorization'=${"automatic"}`);
  return row?.reserved ?? 0;
}

/** A matching usage row can account for a receipt only once. Absence of a gateway id retains the reservation. */
export async function linkPricedResponse(
  db: Database,
  basis: string,
  runId: string,
  logId: string,
) {
  const { householdWrite } = await import("~/server/kernel/gate");
  await householdWrite(db, async (tx) => {
    await getDb(tx).execute(sql`
      INSERT INTO "Decision" (subject,channel,kind,slot,other,value,"actorKind")
      SELECT d.subject,${"assignment"},${"set"},'pricedResponse',${"gateway-log:" + logId},
        jsonb_build_object('gatewayLogId',${logId}::text,'runId',${runId}::text),${"system"}
      FROM "Decision" d WHERE d.subject=${"priced-cohort:" + basis} AND d.slot=${field} AND d."actorKind"=${"system"}
        AND NOT EXISTS (SELECT FROM "Decision" linked WHERE linked.slot='pricedResponse' AND linked."actorKind"=${"system"}
          AND linked.other=${"gateway-log:" + logId})`);
  });
}

export type CohortRetryQuote = {
  owner: RunId;
  fundingBasis: string;
  memberBasis: string;
  maximumUsd: number;
  shares: { hash: string; micros: number }[];
};

/** The retry decision and its exact priced roster commit under the same gate. */
export async function authorizeCohortRetry(
  db: Database,
  quote: CohortRetryQuote,
  member: boolean,
) {
  if (
    !member &&
    (await reservePricedCohort(
      db,
      quote.fundingBasis,
      quote.maximumUsd,
      undefined,
      quote.owner,
    )) !== "reserved"
  )
    return false;
  const basis = member ? "member:" + quote.memberBasis : quote.fundingBasis;
  await getDb(db).execute(sql`
    INSERT INTO "Decision" (channel,subject,slot,kind,other,value,"actorKind")
    SELECT ${"assignment"},'ask:' || a.hash,'pricedRetrySend',${"set"},${basis},
      jsonb_build_object('micros',a.micros,'maximumUsd',${quote.maximumUsd}::numeric,
        'member',${member}::boolean,'owner',${quote.owner}::uuid),${"system"}
    FROM jsonb_to_recordset(${JSON.stringify(quote.shares)}::jsonb) AS a(hash text,micros bigint)
    WHERE NOT EXISTS (SELECT FROM "Decision" d WHERE d.subject='ask:' || a.hash
      AND d.slot='pricedRetrySend' AND d.other=${basis} AND d."actorKind"=${"system"})
  `);
  return true;
}

/** Consume one share before paid transport. Its receipt survives ambiguous delivery. */
export async function consumeCohortRetry(
  db: Database,
  ask: { id: string; inputHash: string; token: string },
  maximumMicros: number,
) {
  const { householdWrite } = await import("~/server/kernel/gate");
  const { readAutomaticAiStop } =
    await import("~/server/domains/run/repo/automatic-ai-stop");
  const { quietHoursEnd } = await import("~/lib/household-date");
  const { AskRetryPriceRequired, WorkDeferredError } =
    await import("~/server/kernel/work-errors");
  return householdWrite(db, async (tx) => {
    const q = getDb(tx);
    const [share] = (
      await q.execute<{
        id: string;
        basis: string;
        owner: RunId;
        micros: number;
        maximumUsd: number;
        member: boolean;
        usedBy: string | null;
        usedSubject: string | null;
      }>(sql`
      SELECT d.id,d.other AS basis,(d.value->>'owner')::uuid AS owner,
        (d.value->>'micros')::float8 AS micros,(d.value->>'maximumUsd')::float8 AS "maximumUsd",
        (d.value->>'member')::boolean AS member,
        used.value->>'claimToken' AS "usedBy", used.subject AS "usedSubject"
      FROM "Decision" d JOIN "Run" r ON r.id=(d.value->>'owner')::uuid
      JOIN "Ask" a ON a.id=${ask.id}::uuid
      LEFT JOIN "Decision" used ON used.other=d.id::text
        AND used.slot='pricedRetrySent' AND used."actorKind"=${"system"}
      WHERE d.subject=${"ask:" + ask.inputHash} AND d.slot='pricedRetrySend'
        AND d."actorKind"=${"system"} AND r.status=${"running"} AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL AND a.state=${"sent"} AND a."claimToken"=${ask.token}::uuid
        AND a."claimDeadline">clock_timestamp() AND a."cancelledAt" IS NULL
        AND a."inputHash"=${ask.inputHash}
        AND r.purpose=${"agent_work"}
        AND EXISTS (SELECT FROM "AskScope" s WHERE s."askId"=a.id
          AND s."runId"=r.id AND s."cancelledAt" IS NULL)
        AND NOT EXISTS (SELECT FROM "Decision" newer WHERE newer.subject=d.subject
          AND newer.slot=d.slot AND newer."actorKind"=d."actorKind"
          AND (newer.at,newer.id)>(d.at,d.id))
      ORDER BY d.at DESC, d.id DESC LIMIT 1 FOR SHARE OF r NOWAIT FOR UPDATE OF a
    `)
    ).rows;
    if (
      !share ||
      maximumMicros > share.micros ||
      (share.usedSubject && share.usedBy !== ask.token)
    )
      throw new AskRetryPriceRequired(
        "The cohort retry or its quoted price changed.",
      );
    const window = aiBudgetWindow();
    const morning = share.member ? null : quietHoursEnd();
    if (morning || (await readAutomaticAiStop(tx, true))) {
      throw new WorkDeferredError(
        "The cohort's automatic work is paused.",
        morning ?? window.end,
        "provider_capacity",
        morning ? undefined : "stopped",
      );
    }
    const original = "priced-cohort:" + share.basis;
    const [reserved] = (
      await q.execute<{ current: boolean }>(sql`
      SELECT other=${"funding-window:" + window.start.toISOString()} AS current
      FROM "Decision" WHERE subject=${original} AND slot=${field} AND "actorKind"=${"system"}
    `)
    ).rows;
    const basis =
      reserved?.current || !reserved
        ? share.basis
        : `${share.basis}:${window.start.toISOString()}`;
    const reservationSubject = "priced-cohort:" + basis;
    if (share.usedSubject) {
      if (share.usedSubject !== reservationSubject)
        throw new AskRetryPriceRequired(
          "This retry needs a quote for the new funding window.",
        );
      return { basis, runId: share.owner };
    }
    const result = await reservePricedCohort(
      tx,
      basis,
      share.maximumUsd,
      share.member ? { runId: share.owner } : undefined,
      share.owner,
    );
    if (result === "approval")
      throw new AskRetryPriceRequired(
        "The household's automatic retry allowance has been used.",
      );
    if (result === "budget")
      throw new WorkDeferredError(
        "The quoted retry waits for the next funding window.",
        window.end,
        "ai_funding_window",
      );
    await q.insert(decision).values({
      channel: "assignment",
      kind: "set",
      actorKind: "system",
      subject: reservationSubject,
      slot: "pricedRetrySent",
      other: share.id,
      value: { micros: share.micros, claimToken: ask.token },
    });
    return { basis, runId: share.owner };
  });
}
