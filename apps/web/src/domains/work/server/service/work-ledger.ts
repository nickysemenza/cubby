import { createHash } from "node:crypto";

import {
  dataCheck,
  dataCheckEntity,
  dataCheckMessage,
  dataChecksByEntity,
  qualityCompleteness,
  scoredEntities,
} from "@cubby/schemas/data-quality";
import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import {
  workLedgerInput,
  type WorkLedgerInput,
  type WorkLedgerOutput,
  type WorkLedgerRow,
} from "@cubby/schemas/work-ledger";
import {
  workOutcomeKey,
  type WorkPriority,
} from "@cubby/schemas/work-priority";
import { sql } from "drizzle-orm";
import { groupBy, uniqBy } from "es-toolkit";
import { z } from "zod";

import { loadUnverifiedStockByLocationShortcodes } from "~/domains/inventory/server/repo/work-sources";
import { productResearchAcquisition } from "~/domains/product/server/repo/research-acquisition";
import { PRODUCT_RESEARCH_CHECKS } from "~/domains/product/server/repo/unattended-product-research";
import { hasHistoricalRepairTurn } from "~/domains/retailer-capture/server/repo/repair-retry";
import { catalogEvidence } from "~/domains/work/server/repo/catalog-visibility";
import {
  readWorkPriorities,
  workLedgerPrioritiesSql,
} from "~/domains/work/server/repo/work-priority";
import { WORK_PRIORITY_TIMEOUT_WARNING } from "~/domains/work/work-ledger-warnings";
import { mapConcurrently } from "~/lib/concurrency-limiter";
import { householdLocalDate } from "~/lib/household-date";
import { formatCurrency } from "~/lib/number-format";
import type { Database } from "~/server/db";
import { createAppError } from "~/server/errors/app-error";
import { storedEntryFor } from "~/server/generic/data-quality/repo/entry";
import {
  evaluateRow,
  isExpected,
  qualityTerms,
} from "~/server/generic/data-quality/repo/presentation";
import { evaluateLiveQuality } from "~/server/generic/data-quality/repo/stored";
import { resolveLiveShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";
import {
  readLedgerCandidatesWith,
  type WorkQueueComposition,
} from "~/server/generic/work-queue/repo/work-queue";
import { readEnrichment } from "~/server/generic/work-queue/repo/work-read";
import { jsonCursor } from "~/server/lib/json-cursor";

import { workQueueComposition } from "./work-queue-composition";

const pageSize = 24;
const ledgerPosition = z.object({
  tier: z.int().min(0).max(3),
  score: z.number(),
  key: z.string(),
});
const ledgerCursor = jsonCursor(
  z.object({
    scope: z.string(),
    rankedAt: z.iso.datetime(),
    after: ledgerPosition,
  }),
  { prefix: "ledger.v2.", invalid: "Invalid Work ledger cursor." },
);

const comparePosition = (
  a: z.output<typeof ledgerPosition>,
  b: z.output<typeof ledgerPosition>,
) =>
  a.tier - b.tier ||
  b.score - a.score ||
  (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

function resourceFor(
  item: Pick<WorkLedgerRow, "entity" | "family" | "executor">,
  check?: string,
) {
  if (check === dataCheck.enum.inventory_verified) return "Stock audit";
  if (item.entity === "shipment") return "Parcel evidence";
  if (item.entity === "purchase" && item.family === "research")
    return "Order evidence";
  if (item.family === "email") return "Retained mail";
  if (item.family === "reconciliation") return "Reconciliation";
  if (item.family === "account") return "Account access";
  if (item.executor === "external") return "External evidence";
  if (item.executor === "automatic") return "Background processing";
  return item.family === "research" ? "Record research" : "Record review";
}

type Candidate = Awaited<
  ReturnType<typeof readLedgerCandidatesWith>
>["candidates"][number];

function ownCheck(item: Pick<WorkLedgerRow, "entity" | "check">) {
  const check = dataCheck.safeParse(item.check).data;
  return check && dataCheckEntity[check] === item.entity ? check : undefined;
}

const daysAgo = (days: number) =>
  days === 0 ? "today" : `${days} ${days === 1 ? "day" : "days"} ago`;

function presentCandidate(
  candidate: Candidate,
  key: string,
  priority: WorkPriority | null,
  historicalTurnAvailable: boolean | undefined,
): WorkLedgerRow {
  const {
    item,
    urgent,
    preserveReason,
    createdDay,
    waitingDays,
    ageDays,
    fixableWeight,
    historicalRepair,
    productResearch,
    itemizedDays,
    rankAmount,
  } = candidate;
  const check = ownCheck({ entity: item.entity, check: candidate.check });
  const waiting = item.executor === "external";
  const boosted = priority !== null;
  const gaps = check ? [{ check, message: dataCheckMessage[check] }] : [];
  const factors = [
    productResearch ? "Product research estimate" : null,
    historicalRepair && historicalTurnAvailable !== undefined
      ? historicalTurnAvailable
        ? "If eligible, Chrome checks this after recent orders on a spare turn"
        : "Today’s spare Chrome turn was used"
      : null,
    boosted
      ? historicalRepair
        ? "Moved up among older orders"
        : "Moved up"
      : null,
    ageDays !== null ? `Bought ${daysAgo(ageDays)}` : null,
    itemizedDays !== null
      ? `Itemized ${daysAgo(itemizedDays)}`
      : createdDay !== null
        ? `Recorded ${daysAgo(waitingDays)}`
        : null,
    rankAmount !== null && rankAmount !== 0
      ? productResearch
        ? `Highest visible line ${formatCurrency(rankAmount)}`
        : formatCurrency(rankAmount)
      : null,
    fixableWeight && ageDays === null && createdDay === null
      ? "Open quality check"
      : null,
  ].filter((factor) => factor !== null);
  let rankReason = factors.join(" · ") || "No age or value recorded";
  const isStockVerification =
    candidate.check === dataCheck.enum.inventory_verified;
  if (isStockVerification) {
    rankReason = boosted
      ? "Verify stock in person · Low priority, grouped by place · Moved up"
      : "Verify stock in person · Low priority, grouped by place";
  } else if (urgent) {
    rankReason = [`Due ${daysAgo(waitingDays)}`, boosted ? "Moved up" : null]
      .filter(Boolean)
      .join(" · ");
  } else if (waiting && !productResearch && !historicalRepair) {
    rankReason = boosted
      ? "Waiting for evidence · Moved up"
      : "Waiting for evidence";
  }
  return {
    ...item,
    // No source-internal key or id is needed to identify the outcome.
    key,
    check: candidate.check,
    priority,
    rankReason,
    resource: resourceFor(item, candidate.check),
    waitingDays: createdDay === null ? undefined : waitingDays,
    rank: { tier: candidate.tier, score: candidate.score },
    scoreAfter: null,
    gaps,
    reason:
      !preserveReason && !waiting && gaps[0] ? gaps[0].message : item.reason,
  };
}

async function attachVisibleQuality(
  db: Database,
  items: readonly WorkLedgerRow[],
  partial: string[],
) {
  const pages = groupBy(
    items.filter((row) => row.id !== null),
    (row) => row.entity ?? "",
  );
  const entities = scoredEntities.filter((entity) => pages[entity]?.length);
  await mapConcurrently(entities, 2, async (entity) => {
    const page = pages[entity] ?? [];
    const warning = `Visible ${entity} quality did not load in time.`;
    const ids = await readEnrichment(partial, warning, () =>
      resolveLiveShortcodes(
        db,
        [...new Set(page.flatMap((row) => row.id ?? []))],
        entity,
      ),
    );
    if (!ids?.size) return;
    const evaluated = await readEnrichment(partial, warning, () =>
      evaluateLiveQuality(db, storedEntryFor(entity), [...ids.values()]),
    );
    if (!evaluated) return;
    const byId = new Map(evaluated.map((row) => [row.shortcode, row]));
    for (const item of page) {
      const live = item.id ? byId.get(item.id) : undefined;
      if (!live) continue;
      const quality = evaluateRow(entity, live);
      item.dataQuality = {
        status: quality.status,
        score: quality.score,
        passed: quality.passed,
        missing: quality.missing,
        exempt: quality.exempt,
        gaps: quality.gaps,
      };
      const check = ownCheck(item);
      if (
        !check ||
        live.checks[check] !== "gap" ||
        item.executor === "external"
      )
        continue;
      const expected = dataChecksByEntity[entity].options.filter((code) =>
        isExpected(live, code),
      );
      const open = new Set(quality.gaps.map((gap) => gap.check));
      const terms = qualityTerms(
        expected,
        expected.filter((code) => open.has(code)),
        expected.filter((code) => live.checks[code] === "waived"),
      );
      item.scoreAfter = qualityCompleteness(
        terms.map((term) =>
          term.check === check ? { ...term, state: "satisfied" } : term,
        ),
      ).score;
    }
  });
}

async function attachPlaceGroups(
  db: Database,
  items: readonly WorkLedgerRow[],
  partial: string[],
) {
  const locationRows = items.filter(
    (row) =>
      row.check === dataCheck.enum.inventory_verified &&
      row.entity === "location" &&
      row.id !== null,
  );
  if (locationRows.length === 0) return;
  const groups = await readEnrichment(
    partial,
    "Unverified stock items by place did not load in time.",
    () =>
      loadUnverifiedStockByLocationShortcodes(
        db,
        locationRows.flatMap((row) => (row.id ? [row.id] : [])),
      ),
  );
  if (!groups) return;
  for (const row of locationRows) {
    if (!row.id) continue;
    const placeGroup = groups.get(row.id);
    if (placeGroup) row.placeGroup = placeGroup;
  }
}

export async function readWorkLedgerWith(
  db: Database,
  composition: WorkQueueComposition,
  memberPartyId: LedgerPartyId,
  input: WorkLedgerInput,
  now = new Date(),
): Promise<WorkLedgerOutput> {
  const { cursor, id, query } = workLedgerInput.parse(input);
  const scope = createHash("sha256")
    .update(JSON.stringify([memberPartyId, id ?? null, query || null]))
    .digest("base64url");
  const position = cursor ? ledgerCursor.decode(cursor) : null;
  if (position && position.scope !== scope)
    throw createAppError(
      "INVALID_INPUT",
      "This cursor belongs to another Work ledger or filter.",
    );
  const rankedAt = position ? new Date(position.rankedAt) : now;
  const visibility = catalogEvidence(memberPartyId);
  const { candidates, partial } = await readLedgerCandidatesWith(
    db,
    composition,
    {
      id,
      query,
      day: householdLocalDate(rankedAt),
      after: position?.after,
      limit: pageSize + 1,
      memberPartyId,
      priorities: workLedgerPrioritiesSql(memberPartyId),
      productResearch: {
        checks: PRODUCT_RESEARCH_CHECKS,
        ctes: visibility.ctes,
        acquisition: (productId) =>
          productResearchAcquisition(
            productId,
            { ledgerPartyId: sql`${memberPartyId}::uuid` },
            visibility.visiblePurchase.expense,
          ),
        observedAt: rankedAt,
      },
    },
  );
  const ranked = candidates
    .flatMap((candidate) =>
      candidate.item.id
        ? [
            {
              candidate,
              outcome: { id: candidate.item.id, check: candidate.check },
              key: workOutcomeKey({
                id: candidate.item.id,
                check: candidate.check,
              }),
              tier: candidate.tier,
              score: candidate.score,
            },
          ]
        : [],
    )
    .sort(comparePosition);
  const unique = uniqBy(ranked, (entry) => entry.key);
  const page = unique.slice(0, pageSize);
  const [priorities, historicalTurnAvailable] = await Promise.all([
    page.length
      ? readEnrichment(partial, WORK_PRIORITY_TIMEOUT_WARNING, () =>
          readWorkPriorities(
            db,
            memberPartyId,
            page.map(({ outcome }) => outcome),
          ),
        )
      : undefined,
    page.some(({ candidate }) => candidate.historicalRepair)
      ? readEnrichment(
          partial,
          "Today’s spare Chrome turn status did not load in time.",
          () => hasHistoricalRepairTurn(db, memberPartyId, now),
        )
      : undefined,
  ]);
  const items = page.map(({ candidate, key }) =>
    presentCandidate(
      candidate,
      key,
      priorities?.get(key) ?? null,
      historicalTurnAvailable,
    ),
  );
  await Promise.all([
    attachVisibleQuality(db, items, partial),
    attachPlaceGroups(db, items, partial),
  ]);
  const last = page.at(-1);
  const boundary =
    last && unique.length > pageSize
      ? { tier: last.tier, score: last.score, key: last.key }
      : undefined;
  return {
    items,
    boundary,
    nextCursor: boundary
      ? ledgerCursor.encode({
          scope,
          rankedAt: rankedAt.toISOString(),
          after: boundary,
        })
      : null,
    observedAt: now.toISOString(),
    partial: [...new Set(partial)],
  };
}

export const readMemberWorkLedger = (
  db: Database,
  memberPartyId: LedgerPartyId,
  input: WorkLedgerInput,
) => readWorkLedgerWith(db, workQueueComposition(), memberPartyId, input);
