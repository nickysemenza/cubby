import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  PhotoGroupProposal,
  PhotoGroupProposalList,
} from "@cubby/schemas/photo-import-run";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { and, desc, DrizzleQueryError, eq, isNull, sql } from "drizzle-orm";

import { mapConcurrently } from "~/lib/concurrency-limiter";
import { findErrorCause } from "~/lib/error-diagnostics";
import { appendDecisions } from "~/server/ai/fields/repo/append-decisions";
import type { Database } from "~/server/db";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { ilikeContains, notDeleted } from "~/server/db/helpers/predicates";
import {
  expense,
  photoGroupProposal,
  product,
  purchase,
} from "~/server/db/schema";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { databaseFailureClass } from "~/server/errors/db-errors";
import { reportServerError } from "~/server/errors/report-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  loadPhotoAcceptedSourceLines,
  photoProductCandidates,
  selectedPhotoProductComparison,
  type ProductVariantComparator,
  type VisualProductMatchLookup,
} from "./photo-product-candidates";
import { listPhotoGroupProposals } from "./run/proposals";

const scopes = (proposal: PhotoGroupProposal) => [
  ...new Set(
    [
      ...proposal.images.map((image) => image.id),
      ...proposal.skip.map((image) => image.id),
      ...(proposal.review?.candidateScopeImageIds ?? []),
    ].map((id) => `photo-group-image:${id}`),
  ),
];

/** Each rejection follows its constituent photos through arbitrary regrouping. */
export async function rejectPhotoProductCandidate(
  db: Database,
  input: {
    runId: string;
    groupKey: string;
    productId: string;
    operationId: string;
  },
  context: EntityKernelContext,
) {
  return withTransactionDatabase(db, async (txDb) => {
    const review = await listPhotoGroupProposals(txDb, input.runId);
    const proposal = review.proposals.find(
      (item) => item.groupKey === input.groupKey,
    );
    if (!proposal || proposal.state !== "proposed")
      throw new Error("Proposed photo group was not found");
    const productId = await resolveOrThrow(txDb, "product", input.productId);
    const runId = await resolveOrThrow(txDb, "run", input.runId);
    for (const scope of scopes(proposal)) {
      const imageId = await resolveOrThrow(
        txDb,
        "image",
        scope.slice("photo-group-image:".length),
      );
      await appendDecisions(txDb, context.actorContext, [
        {
          channel: "veto",
          kind: "veto",
          subject: `photo-candidate/${runId}/${imageId}`,
          field: "product",
          value: productId,
          proposalHash: `${input.operationId}:${scope}`,
        },
      ]);
    }
    return { ...review, results: [], frozenGroupKeys: [] };
  });
}

async function loadRunRejections(db: Database, runId: string) {
  const runUuid = await resolveOrThrow(db, "run", runId);
  const rows = await getDb(db).execute<{
    scope: { scope: string };
    id: string;
    name: string;
  }>(sql`
    SELECT jsonb_build_object(${"scope"}::text, ${"photo-group-image:"} || image.shortcode) AS scope,
      p.shortcode AS id, p.name
    FROM (SELECT DISTINCT ON (subject, slot) * FROM "Decision" WHERE subject LIKE ${`photo-candidate/${runUuid}/%`}
      AND channel=${"veto"} AND field=${"product"} ORDER BY subject, slot, at DESC, id DESC) d
    JOIN "Product" p ON p.id::text=d.value #>> '{}' JOIN "Image" image ON image.id::text=split_part(d.subject, '/', 3)
    WHERE d.kind=${"veto"} AND ${notDeleted("p")}`);
  return rows.rows;
}

export async function loadRejectedPhotoProductCandidates(
  db: Database,
  runId: string,
  proposal: PhotoGroupProposal,
  snapshot?: Awaited<ReturnType<typeof loadRunRejections>>,
) {
  const wanted = new Set(scopes(proposal));
  const rows = snapshot ?? (await loadRunRejections(db, runId));
  const rejected = new Map(
    rows
      .filter((row) => row.scope && wanted.has(row.scope.scope))
      .map((row) => [
        row.id,
        {
          id: parseShortcodeFor("product", row.id),
          name: row.name,
          rejected: true as const,
        },
      ]),
  );
  return [...rejected.values()];
}

const isQueryError = (value: unknown): value is DrizzleQueryError =>
  value instanceof DrizzleQueryError;

/**
 * A failed group is returned, not thrown, so it is reported here. A database
 * failure's message holds its SQL and parameters, which stay in the report.
 */
function candidateFailure<TError>(error: TError): string {
  reportServerError(error, { operation: "photoImport.candidates" });
  return findErrorCause(error, isQueryError) || databaseFailureClass(error)
    ? "Cubby couldn't compare this group with existing Products."
    : getErrorMessage(error);
}

/** Requested groups start together; callers partition invocations without limiting total decisions. */
export async function photoRunCandidates(
  db: Database,
  review: PhotoGroupProposalList,
  images: Parameters<typeof photoProductCandidates>[2],
  actor: ActorContext,
  compareVariants: ProductVariantComparator,
  groupKeys?: readonly string[],
  findVisualMatches?: VisualProductMatchLookup,
) {
  const proposals = groupKeys
    ? review.proposals.filter((proposal) =>
        groupKeys.includes(proposal.groupKey),
      )
    : review.proposals;
  let rejections: Awaited<ReturnType<typeof loadRunRejections>>;
  try {
    rejections = await loadRunRejections(db, review.runId);
  } catch (error) {
    const message = candidateFailure(error);
    return {
      groups: proposals.map((proposal) => ({
        groupKey: proposal.groupKey,
        status: "failed",
        error: message,
        candidates: [],
        rejectedCandidates: [],
        selectedComparison: null,
      })),
    };
  }
  const groups = await mapConcurrently(proposals, 2, async (proposal) => {
    let rejectedCandidates: Awaited<
      ReturnType<typeof loadRejectedPhotoProductCandidates>
    > = [];
    try {
      rejectedCandidates = await loadRejectedPhotoProductCandidates(
        db,
        review.runId,
        proposal,
        rejections,
      );
      const { candidates, visualUnavailable } = await photoProductCandidates(
        db,
        proposal,
        images,
        actor,
        compareVariants,
        rejectedCandidates.map((item) => item.id),
        findVisualMatches,
      );
      const selectedId =
        proposal.product.kind === "existing"
          ? proposal.product.existing?.id
          : null;
      const rankedSelected = candidates.find((item) => item.id === selectedId);
      const selectedComparison = rankedSelected
        ? {
            id: rankedSelected.id,
            variant: rankedSelected.match.variant,
            crossCheck: rankedSelected.crossCheck ?? [],
          }
        : await selectedPhotoProductComparison(
            db,
            proposal,
            images ?? [],
            actor,
            compareVariants,
          );
      return {
        groupKey: proposal.groupKey,
        status: "ready" as const,
        error: null,
        candidates,
        rejectedCandidates,
        selectedComparison,
        ...(visualUnavailable ? { visualUnavailable } : {}),
      };
    } catch (error) {
      return {
        groupKey: proposal.groupKey,
        status: "failed" as const,
        error: candidateFailure(error),
        candidates: [],
        rejectedCandidates,
        selectedComparison: null,
      };
    }
  });
  return { groups };
}

async function committedGroup(db: Database, runId: string, groupKey: string) {
  const id = await resolveOrThrow(db, "run", runId);
  const [group] = await getDb(db)
    .select({
      productId: photoGroupProposal.productId,
      productName: product.name,
      productCode: product.shortcode,
    })
    .from(photoGroupProposal)
    .innerJoin(
      product,
      and(eq(photoGroupProposal.productId, product.id), notDeleted(product)),
    )
    .where(
      and(
        eq(photoGroupProposal.runId, id),
        eq(photoGroupProposal.groupKey, groupKey),
        eq(photoGroupProposal.state, "committed"),
      ),
    )
    .limit(1);
  if (!group?.productId)
    throw new Error("A committed group with a live Product is required");
  return group;
}

/** Bounded, source-backed lines the reviewer may choose to attribute after approval. */
export async function linkablePhotoGroupExpenses(
  db: Database,
  input: { runId: string; groupKey: string; search?: string },
  actor: Pick<ActorContext, "userId">,
) {
  const group = await committedGroup(db, input.runId, input.groupKey);
  const query = input.search?.trim() || group.productName;
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 3)
    .slice(0, 4);
  const patterns = words.length ? words : [query];
  const rows = await getDb(db)
    .select({
      id: expense.id,
      code: expense.shortcode,
      name: expense.name,
      date: expense.date,
      cost: expenseCostDollarsSql(),
      productQuantity: expense.productQuantity,
      purchaseId: expense.purchaseId,
      purchaseCode: purchase.shortcode,
      purchaseLabel: purchase.displayLabel,
      lineKind: expense.lineKind,
    })
    .from(expense)
    .leftJoin(
      purchase,
      and(eq(expense.purchaseId, purchase.id), notDeleted(purchase)),
    )
    .where(
      and(
        notDeleted(expense),
        isNull(expense.productId),
        eq(expense.lineKind, "principal"),
        eq(expense.lineBasis, "item_line"),
        sql`${expense.name} ILIKE ANY(${textArrayParam(patterns.map(ilikeContains))})`,
      ),
    )
    .orderBy(desc(expense.date), desc(expense.id))
    .limit(25);
  const acceptedSourceLines = await loadPhotoAcceptedSourceLines(
    db,
    rows,
    actor,
  );
  return {
    productId: parseShortcodeFor("product", group.productCode),
    productName: group.productName,
    lines: rows.map((row) => ({
      expenseId: parseShortcodeFor("expense", row.code),
      acceptedSourceLines: acceptedSourceLines.get(row.id) ?? [],
      name: row.name,
      date: row.date,
      cost: row.cost,
      productQuantity: row.productQuantity,
      purchaseId: row.purchaseCode
        ? parseShortcodeFor("purchase", row.purchaseCode)
        : null,
      purchaseLabel: row.purchaseLabel,
      expectedQuantityDelta:
        row.productQuantity == null
          ? null
          : row.cost != null && row.cost < 0
            ? -Math.abs(row.productQuantity)
            : row.cost != null && row.cost > 0
              ? Math.abs(row.productQuantity)
              : row.productQuantity,
    })),
  };
}
