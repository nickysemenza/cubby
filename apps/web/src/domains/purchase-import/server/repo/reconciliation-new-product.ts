import type { RunId } from "@cubby/schemas/identifiers";
import {
  extractedPurchaseLine,
  importExtractionOutcome,
  importSourceKind,
  preparedProductCandidate,
  type ExtractedPurchaseLine,
  type SourceOrderReconciliationResolution,
} from "@cubby/schemas/purchase-import";
import { cents } from "@cubby/schemas/values/money";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";

import {
  importedLineMatchesExpense,
  sameLineTitle,
} from "~/domains/purchase-money/server/policy/import-lines";
import { sourceObservationIdentityMatches } from "~/domains/purchase-money/server/repo/source-observation-identity";
import type { DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  importPreparedLine,
  importPreparedOrder,
  run,
  sourceOrderObservation,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import {
  acceptedSourceExtraction,
  reconciliationFingerprint,
} from "./reconciliation-observations";
import type { ReconciliationState } from "./reconciliation-state";
import { assertNewLineProductIdentity } from "./writer";

type ReviewedLine = SourceOrderReconciliationResolution["lines"][number];

/**
 * Other accepted sources on the Purchase block only by an actual claim on the
 * selected item: a Product binding for the same item, or a known extraction
 * that contradicts the order identity or the item's quantity or price. Partial
 * lifecycle mail is a consistent subset, and unknown history stays unknown.
 */
export async function acceptedSiblingConflicts(
  tx: DrizzleTransaction,
  state: Pick<
    ReconciliationState,
    "observation" | "sourceOrders" | "productBindings"
  > & { associationId?: string },
  line: ExtractedPurchaseLine,
) {
  const siblings = [];
  for (const order of state.sourceOrders) {
    if (
      order.id === state.associationId ||
      order.acceptedObservationId === state.observation.id
    )
      continue;
    const candidate = (await acceptedSourceExtraction(tx, order))?.extraction
      .candidate;
    const [observation] = order.acceptedObservationId
      ? await tx
          .select({ productBindings: sourceOrderObservation.productBindings })
          .from(sourceOrderObservation)
          .where(eq(sourceOrderObservation.id, order.acceptedObservationId))
      : [];
    const bindings = [
      ...state.productBindings.filter(
        (binding) =>
          binding.sourceOrderId === order.id && binding.productId !== null,
      ),
      ...(observation?.productBindings.filter((binding) => binding.productId) ??
        []),
    ];
    siblings.push({ candidate, bindings });
  }
  return sourceItemConflicts(
    state.observation.extraction.candidate,
    line,
    siblings,
  );
}

/** Shared item ownership and contradiction policy for retained and canonical accepted sources. */
export function sourceItemConflicts(
  ours:
    | (typeof sourceOrderObservation.$inferSelect.extraction)["candidate"]
    | undefined,
  line: ExtractedPurchaseLine,
  siblings: readonly {
    candidate:
      | (typeof sourceOrderObservation.$inferSelect.extraction)["candidate"]
      | undefined;
    bindings: readonly { lineIndex: number }[];
  }[],
) {
  let competingBindings = 0;
  let contradicting = 0;
  for (const { candidate, bindings } of siblings) {
    if (!candidate || !ours) {
      // A real binding with unknown line history cannot be declared unrelated.
      if (bindings.length) competingBindings++;
      continue;
    }
    const items = candidate.lines.flatMap((row, lineIndex) =>
      sameLineTitle(row.title, line.title) &&
      (row.lineKind ?? line.lineKind) === line.lineKind
        ? [{ row, lineIndex }]
        : [],
    );
    const quantity = line.quantity ?? 1;
    if (
      (candidate.orderId !== null &&
        ours.orderId !== null &&
        candidate.orderId !== ours.orderId) ||
      (candidate.currency !== null &&
        ours.currency !== null &&
        candidate.currency !== ours.currency) ||
      items.reduce((sum, { row }) => sum + (row.quantity ?? 1), 0) > quantity ||
      items.some(
        ({ row }) =>
          (row.quantity ?? 1) === quantity &&
          (row.amount === null || line.amount === null
            ? row.amount !== line.amount
            : cents(row.amount) !== cents(line.amount)),
      )
    )
      contradicting++;
    if (
      bindings.some(
        (binding) =>
          !candidate.lines[binding.lineIndex] ||
          items.some(({ lineIndex }) => lineIndex === binding.lineIndex),
      )
    )
      competingBindings++;
  }
  return { competingBindings, contradicting };
}

async function newProductRepairLine(
  tx: DrizzleTransaction,
  state: ReconciliationState,
  binding: ReviewedLine,
) {
  const line = state.observation.extraction.candidate?.lines[binding.lineIndex];
  const selected = state.expenses.find(
    (row) => row.shortcode === binding.expenseId,
  );
  const sameRows = line
    ? state.expenses.filter(
        (row) =>
          row.purchaseId === state.target.id &&
          row.economicRole === "vendor" &&
          importedLineMatchesExpense(
            {
              title: row.name,
              amount: row.cost,
              lineKind: row.lineKind,
              productQuantity: row.productQuantity,
            },
            line,
          ),
      )
    : [];
  const ledgerClaimCount = state.ledgerClaims.filter(
    (claim) => claim.expenseId === selected?.id,
  ).length;
  const siblings = line
    ? await acceptedSiblingConflicts(
        tx,
        { ...state, associationId: state.association?.id },
        line,
      )
    : { competingBindings: 0, contradicting: 0 };
  if (
    !line ||
    line.lineKind !== "principal" ||
    binding.productId ||
    !selected ||
    selected.productId ||
    selected.economicRole !== "vendor" ||
    selected.lineBasis !== "item_line" ||
    sameRows.length !== 1 ||
    sameRows[0]?.id !== selected.id ||
    ledgerClaimCount > 0 ||
    siblings.competingBindings > 0 ||
    siblings.contradicting > 0
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      `New Product repair requires one exact unbound item Expense without competing source ownership. Line ${binding.lineIndex}: line kind ${line?.lineKind ?? "missing"}; requested existing Product ${binding.productId ? "yes" : "no"}; selected Expense ${selected ? "found" : "missing"}; selected Product ${selected?.productId ? "bound" : "unbound"}; economic role ${selected?.economicRole ?? "missing"}; line basis ${selected?.lineBasis ?? "missing"}; exact matching item Expenses: ${sameRows.length}; selected exact match ${selected && sameRows[0]?.id === selected.id ? "yes" : "no"}; ledger source claims: ${ledgerClaimCount}; competing accepted source bindings: ${siblings.competingBindings}; contradicting accepted sources: ${siblings.contradicting}.`,
    );
  return line;
}

/**
 * Freeze the reviewed line against the accepted original's preparation. Each
 * equivalent preparation keeps its own fingerprint, so a review frozen
 * against any of them stays valid when a later equivalent one appears.
 */
export async function freezePreparedNewProductLine(
  tx: DrizzleTransaction,
  line: ExtractedPurchaseLine,
  vendorId: typeof sourceOrderObservation.$inferSelect.vendorId,
  binding: ReviewedLine,
  preparations: readonly AcceptedPreparation[],
) {
  const accepted = await reconciliationFingerprint(line);
  const fingerprints: string[] = [];
  for (const { order, lines } of preparations) {
    const stored = lines.find((row) => row.position === binding.lineIndex);
    if (
      !stored ||
      (await reconciliationFingerprint(
        extractedPurchaseLine.parse(stored.line),
      )) !== accepted
    )
      throw createAppError(
        "PURCHASE_IMPORT_REVIEW_STALE",
        "Accepted original prepared line is missing or changed.",
      );
    fingerprints.push(
      await reconciliationFingerprint({
        order,
        line: {
          ...stored,
          candidates: z
            .array(preparedProductCandidate)
            .parse(stored.candidates),
        },
      }),
    );
  }
  const distinctFrom = [];
  for (const distinct of binding.newProduct?.distinctFrom ?? [])
    distinctFrom.push({
      ...distinct,
      productId: await resolveOrThrow(tx, "product", distinct.productId),
    });
  await assertNewLineProductIdentity(tx, line, vendorId, distinctFrom);
  const reviewed = binding.newProduct?.preparedFingerprint;
  if (reviewed && !fingerprints.includes(reviewed))
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Accepted original preparation changed after review; prepare it again.",
    );
  const [first] = fingerprints;
  if (!first)
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Accepted original preparation is missing, changed or ambiguous.",
    );
  return reviewed ?? first;
}

/** A fresh owned preparation may review the same immutable original. Never
 * infer an extraction or binding from today's ledger when history is unknown. */
export async function reviewPreparedNewProducts(
  tx: DrizzleTransaction,
  state: ReconciliationState,
  resolution: SourceOrderReconciliationResolution,
): Promise<SourceOrderReconciliationResolution> {
  const requests = resolution.lines.filter((binding) => binding.newProduct);
  if (!requests.length) return resolution;
  if (
    resolution.kind !== "attach_only" ||
    !state.association ||
    (state.association.acceptedObservationId !== state.observation.id &&
      !state.currentOriginalReview)
  )
    throw createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "New Product repair requires a known accepted original and its preparation.",
    );
  const source = state.currentOriginalReview
    ? state.family.root
    : state.family.members.find(
        (claim) => claim.id === state.observation.sourceClaimId,
      );
  if (!source)
    throw new Error("Accepted original preparation ownership is unknown.");
  const preparations = await readAcceptedPreparation(
    tx,
    state.observation,
    source,
    state.family.root.ledgerPartyId,
    state.target.vendorId,
  );
  const prepared = new Map<number, string>();
  for (const binding of requests) {
    prepared.set(
      binding.lineIndex,
      await freezePreparedNewProductLine(
        tx,
        await newProductRepairLine(tx, state, binding),
        state.target.vendorId,
        binding,
        preparations,
      ),
    );
  }
  return {
    ...resolution,
    lines: resolution.lines.map((binding) =>
      binding.newProduct
        ? {
            ...binding,
            newProduct: {
              ...binding.newProduct,
              preparedFingerprint: prepared.get(binding.lineIndex)!,
            },
          }
        : binding,
    ),
  };
}

type AcceptedPreparation = {
  order: typeof importPreparedOrder.$inferSelect;
  lines: (typeof importPreparedLine.$inferSelect)[];
};

/**
 * What a preparation contributes to Product binding: its retained images,
 * lines, identifiers and candidates. Row identity, run, target, line ids and
 * an already authenticated evidence checksum differ between repeated
 * identical preparations.
 */
const preparationSnapshot = ({ order, lines }: AcceptedPreparation) =>
  reconciliationFingerprint({
    primaryDocumentImageId: order.primaryDocumentImageId,
    screenshotImageId: order.screenshotImageId,
    lines: lines
      .toSorted((a, b) => a.position - b.position)
      .map(({ position, line, identifiers, candidates }) => ({
        position,
        line,
        identifiers,
        candidates,
      })),
  });

/**
 * Read the immutable original preparation under its member and source
 * ownership. Mail evidence (a message or one of its attachments) is the
 * message itself, so its evidence checksum must equal the source checksum.
 * Other sources may prepare from separate evidence; that preparation proves
 * the original only with the same retained document and screenshot, and only
 * when the original retained at least one of them. Repeated identical preparations are one original:
 * every match must be an equivalent snapshot, earliest first.
 */
export async function readAcceptedPreparation(
  tx: DrizzleTransaction,
  observation: typeof sourceOrderObservation.$inferSelect,
  source: { kind: string; externalKey: string },
  ownerId: NonNullable<
    typeof sourceOrderObservation.$inferSelect.ledgerPartyId
  >,
  vendorId: typeof sourceOrderObservation.$inferSelect.vendorId,
  selection?: { run: string; stableOrderId: string },
): Promise<AcceptedPreparation[]> {
  const selectedRunId = selection
    ? await resolveOrThrow(tx, "run", selection.run)
    : null;
  const isMail =
    source.kind === importSourceKind.enum.mail_message ||
    source.kind === importSourceKind.enum.mail_attachment;
  // Equal null image IDs prove nothing: only a retained document or
  // screenshot can stand in for the original's evidence checksum.
  const hasRetainedImages =
    observation.primaryDocumentImageId !== null ||
    observation.screenshotImageId !== null;
  const readOrders = (runId: RunId | null) =>
    tx
      .select({ order: importPreparedOrder })
      .from(importPreparedOrder)
      .innerJoin(
        run,
        and(
          selectedRunId
            ? eq(importPreparedOrder.runId, selectedRunId)
            : runId
              ? eq(importPreparedOrder.runId, runId)
              : undefined,
          eq(run.id, importPreparedOrder.runId),
          eq(run.ledgerPartyId, ownerId),
          notDeleted(run),
        ),
      )
      .where(
        and(
          eq(importPreparedOrder.sourceKind, source.kind),
          selection
            ? eq(importPreparedOrder.stableOrderId, selection.stableOrderId)
            : undefined,
          eq(importPreparedOrder.sourceExternalKey, source.externalKey),
          eq(importPreparedOrder.sourceChecksum, observation.checksum),
          isMail
            ? eq(importPreparedOrder.evidenceChecksum, observation.checksum)
            : undefined,
        ),
      )
      .orderBy(asc(importPreparedOrder.createdAt), asc(importPreparedOrder.id))
      .limit(51)
      .for("share", { of: importPreparedOrder });
  const authentic = (order: typeof importPreparedOrder.$inferSelect) =>
    order.evidenceChecksum === observation.checksum ||
    (!isMail &&
      hasRetainedImages &&
      order.primaryDocumentImageId === observation.primaryDocumentImageId &&
      order.screenshotImageId === observation.screenshotImageId);
  const fingerprint = (
    outcome: typeof observation.extraction,
    orderTime: boolean,
  ) =>
    reconciliationFingerprint(
      orderTime || !outcome.candidate
        ? outcome
        : { ...outcome, candidate: { ...outcome.candidate, orderedAt: null } },
    );
  // Later equivalent reviews must not make a valid original ambiguous or
  // consume its bounded lookup. Fallback history is inspected only if needed.
  const scopes =
    observation.runId && !selection
      ? [observation.runId, null]
      : [observation.runId];
  let orders: Awaited<ReturnType<typeof readOrders>> = [];
  let matches: (typeof orders)[number]["order"][] = [];
  // A preparation serves only Product binding here: its lines and candidates
  // are read, its order time never is. A sender that prints no order date
  // leaves each extraction its own receipt-derived time, so when no
  // preparation repeats the accepted extraction exactly, one that differs
  // from it only in order time is the same original. The accepted time stays
  // as recorded; every other field still has to match.
  search: for (const orderTime of [true, false]) {
    const accepted = await fingerprint(observation.extraction, orderTime);
    for (const runId of scopes) {
      orders = await readOrders(runId);
      matches = [];
      for (const { order } of orders)
        if (
          authentic(order) &&
          (await fingerprint(
            importExtractionOutcome.parse(order.extraction),
            orderTime,
          )) === accepted
        )
          matches.push(order);
      if (matches.length) break search;
    }
  }
  const refuse = () =>
    createAppError(
      "PURCHASE_IMPORT_REVIEW_STALE",
      "Accepted original preparation is missing, changed or ambiguous.",
    );
  if (orders.length > 50 || !matches.length) throw refuse();
  const preparations: AcceptedPreparation[] = [];
  let snapshot: string | undefined;
  for (const order of matches) {
    if (
      !order.vendorId ||
      !(await sourceObservationIdentityMatches(
        tx,
        "vendor",
        order.vendorId,
        vendorId,
      ))
    )
      throw refuse();
    const lines = await tx
      .select()
      .from(importPreparedLine)
      .where(eq(importPreparedLine.preparedOrderId, order.id))
      .for("share");
    const preparation = { order, lines };
    const current = await preparationSnapshot(preparation);
    if (snapshot !== undefined && snapshot !== current) throw refuse();
    snapshot = current;
    preparations.push(preparation);
  }
  return preparations;
}
