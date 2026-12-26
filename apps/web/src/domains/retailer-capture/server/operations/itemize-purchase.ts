import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { ActorContext } from "@cubby/schemas/context";
import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
import { MAIL_READ_TEXT_MAX_BYTES } from "@cubby/schemas/mailbox-research";
import { isBrowserReviewHeld } from "@cubby/schemas/purchase-import";
import type {
  ItemizationField,
  ItemizePurchaseRequest,
  ItemizePurchaseResult,
} from "@cubby/schemas/purchase-itemization";
import { captureProductResolution } from "@cubby/schemas/retailer-capture";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { and, eq, inArray, like, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { watchNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  matchUndoneOrder,
  releaseUndoneOrder,
} from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  digestOtherPurchases,
  joinItemizationParts,
  loadItemizationGraph,
  lockPossibleParts,
  readItemizations,
  ownUndoneHolds,
  partyCents,
  recordItemization,
  releaseUndoneItemization,
  splitShares,
  type ItemizationGraph,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  settleOrderEvidence,
  type SettleOrderOutcome,
} from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import { updatePurchase } from "~/domains/purchase/server/repo/purchase";
import { closeOrderSourceReviews } from "~/domains/run/server/repo/import-review-gaps";
import { executeLeasedOperation } from "~/domains/run/server/repo/operation";
import { insertOperation } from "~/domains/run/server/repo/run-operation";
import { plainDateDaysBetween } from "~/lib/household-date";
import { normalizeExtractedDate } from "~/lib/printed-date";
import {
  type AiChatRequest,
  type AiStructuredFeature,
  MODEL_FOR_TIER,
} from "~/server/ai/policy/feature-identity";
import {
  BROWSER_ORDER_EXTRACTION_FEATURE,
  ITEM_PAIRS_FEATURE,
} from "~/server/ai/policy/features";
import {
  linkedReceiptSchema,
  type AnsweredOrder,
  type BrowserClipBundle,
  type BrowserExtractedOrder,
} from "~/server/ai/policy/prompts/browser-clip";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withRetriedMoneyLock } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  purchase,
  run as runTable,
  runOperation,
  spendingCategory,
} from "~/server/db/schema";
import { AppError } from "~/server/errors/app-error";
import { createLogger } from "~/server/observability/log";

import {
  autoSettleDecision,
  captureInputFromExtraction,
  claimAsExtraction,
  conservationRefusal,
  includedDiscount,
  isOnlyEstimated,
  lacksOnlyPaidAmount,
  previewOnlyReasons,
  tenderClean,
  paidOtherwise,
  withWholePayment,
} from "../policy/ai-receipt-extraction";
import {
  checkAnswers,
  checkLinkedMail,
  checkReadingsAgree,
  checkSameItems,
  checkSameMoney,
  checkStoredPage,
  isAllYes,
  ItemizationRefused,
  type PageFacts,
  isLabelled,
  printsOnly,
  printsTotal,
  provenCard,
  provesTotal,
  readingsGiveCard,
  refuse,
  sharedUnit,
  withoutIncluded,
} from "../policy/printed-order";
import { isUnattended } from "../policy/unattended-repair";
import {
  lockCapture,
  orderAccountConflict,
  toBinding,
  type CaptureBinding,
} from "../repo/grants";
import {
  findUnreleasedHolds,
  heldCopyDifferences,
  linkHeldCopy,
  memberReasons,
  releaseHold,
  settleHold,
} from "../repo/held-receipts";
import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  citedOrderMail,
  loadOrderMails,
  orderConfirmation,
  type LoadedMail,
} from "../repo/order-mail";
import { isOrderTakenBack } from "../repo/order-number-guard";
import { ORDER_READING } from "../repo/printed-counts";
import { purchaseOrderKey } from "../repo/purchase-scope";
import {
  checkRecordedPayment,
  recordedPayments,
  soleCharge,
} from "../repo/recorded-payments";
import { mayContinue } from "../repo/repair-admission";
import { readCapturedObservation } from "../repo/settle-receipt";
import { bundleOf, captureKeys, replayAliases } from "./clip-handler";
import {
  admittedByMail,
  assertSameRequest,
  lockRepairTarget,
  purchaseStore,
  readRunPage,
  repairUnauthorized,
  type EnterRepair,
  type RepairDispatch,
  type RepairScope,
} from "./repair-target";

const log = createLogger("itemize-purchase");
type OrderReading = { order: AnsweredOrder; model: string };
/** Reads the order on a page. It is given the page and nothing of the claim. */
export type OrderReader = (
  page: BrowserClipBundle,
  owner: {
    db: Database;
    runId: RunId;
    includedOnly: boolean;
    /** Ask a stronger model afresh. It is not told why. */
    again?: boolean;
    /** Throws once the Run may send nothing more. Ask before every send. */
    beforeSend: () => Promise<void>;
  },
) => Promise<OrderReading>;

/**
 * The amounts Cubby already recorded for the Purchase. Each must equal the
 * printed total, so a page can only explain money, never change it.
 */
function checkRecordedMoney(graph: ItemizationGraph, totalMinor: bigint) {
  const minor = (value: unknown) =>
    typeof value === "number" ? BigInt(value) : null;
  const sum = (values: readonly unknown[]) =>
    values.reduce<bigint>((total, value) => total + (minor(value) ?? 0n), 0n);
  const recorded = [
    minor(graph.purchase.statedTotalMinor),
    graph.expenses.length
      ? sum(graph.expenses.map((line) => line.costMinor))
      : null,
    graph.allocations.length
      ? sum(graph.allocations.map((entry) => entry.amountMinor))
      : null,
  ].filter((value) => value !== null);
  if (recorded.some((value) => value !== totalMinor))
    refuse(
      "total_differs",
      "The printed total is not what Cubby recorded for this purchase.",
    );
  return recorded.length > 0;
}

/** An order's one tip and the rest of its total, or nothing. */
function tipAndRest({ charges, total }: ItemizePurchaseRequest["order"]) {
  const [tip, ...others] = charges.filter(({ kind }) => kind === "tip");
  if (!tip || others.length) return [];
  const tipMinor = moneyToMinor(tip.amount);
  const restMinor = moneyToMinor(total) - tipMinor;
  return tipMinor > 0n && restMinor > 0n ? [restMinor, tipMinor] : [];
}

type CitedMail = Awaited<ReturnType<typeof citedOrderMail>>;
/** A mail's own key. A page needs none here, as it always prints a number. */
const externalKeyOf = (mail: CitedMail["mail"] | null) =>
  mail?.externalKey ?? "";
/** A store, with the member's account there when a page shows whose it is. */
type StoreBinding = Pick<
  CaptureBinding,
  "vendorId" | "vendorShortcode" | "vendorName" | "ledgerPartyId"
> &
  Partial<Pick<CaptureBinding, "vendorAccountShortcode">>;

/** File the order as this Run's evidence, and read back what was stored. */
async function recordCapture(
  tx: Database,
  actor: ActorContext,
  ledgerPartyId: LedgerPartyId,
  binding: StoreBinding,
  order: ReturnType<typeof claimAsExtraction>,
  source: {
    externalKey: string;
    run: string;
    namesAccount: boolean;
    mail: CitedMail["mail"] | null;
    /** How the Run's page was read, or null when a mail was cited. */
    route: EvidenceRoute | null;
    purchaseId: PurchaseId;
  },
) {
  const { mail } = source;
  const { orders } = captureInputFromExtraction(order, {
    vendorShortcode: binding.vendorShortcode,
    vendorName: binding.vendorName,
    vendorAccountShortcode: source.namesAccount
      ? binding.vendorAccountShortcode
      : undefined,
    externalKey: source.externalKey,
  });
  const [captured] = orders;
  if (mail && captured) {
    // Keep each live Product the mail's own import gave an item, where one line
    // on either side has its title and amount. The one item of both needs no
    // title, which the import can word its own way, if it found the number.
    const { rows } = await repositoryQueries(tx).execute<
      Record<string, unknown>
    >(sql`
      SELECT ${"existing"}::text AS kind, min(own.n)::int - 1 AS "lineIndex", min(p.shortcode) AS "productId"
      FROM (SELECT * FROM "SourceOrderObservation" WHERE "purchaseId" = ${source.purchaseId}
          AND "sourceExternalKey" = ${mail.externalKey} AND checksum = ${mail.checksum}
          ORDER BY "createdAt" DESC LIMIT 1) import
        CROSS JOIN jsonb_array_elements(import.extraction#>'{candidate,lines}') WITH ORDINALITY read(line, n)
        JOIN jsonb_array_elements(${JSON.stringify(captured.lines)}::jsonb) WITH ORDINALITY own(line, n)
          ON own.line->'amount' = read.line->'amount' AND (own.line->'title' = read.line->'title'
            OR ${order.lines.length === 1} AND position('/order/' in import."orderKey") > 0 AND own.line->>'lineKind' = ${"principal"}
              AND (SELECT count(*) FROM jsonb_array_elements(import.extraction#>'{candidate,lines}') item WHERE item->>'lineKind' = ${"principal"}) = 1)
        LEFT JOIN jsonb_array_elements(import."productBindings") bound ON (bound->>'lineIndex')::int = read.n - 1
        LEFT JOIN "Entity" e ON e.id = (bound->>'productId')::uuid
        LEFT JOIN "Product" p ON p.id = coalesce(e."mergedIntoId", e.id) AND ${notDeleted("p")}
      GROUP BY read.line->'title', read.line->'amount' HAVING count(*) = 1 AND count(p.id) = 1`);
    captured.productResolutions = z.array(captureProductResolution).parse(rows);
  }
  const { items } = await ingestRetailerCapture(
    tx,
    actor,
    ledgerPartyId,
    { orders, runId: parseShortcodeFor("run", source.run) },
    {
      parkNothing: true,
      mail: mail ?? undefined,
      route: source.route ?? undefined,
    },
  );
  const [item] = items;
  return item
    ? readCapturedObservation(
        tx,
        {
          ledgerPartyId,
          vendorId: binding.vendorId,
          externalKey: item.externalKey,
          checksum: item.checksum,
          orderId: order.orderId,
        },
        mail ? "mail_message" : undefined,
      )
    : null;
}

/** The kernel's own answer, accepted only when it itemized the target. */
function settledLines(
  outcome: SettleOrderOutcome | undefined,
  target: PurchaseId,
  wasEmpty: boolean,
): readonly string[] {
  const result = outcome?.result;
  if (!result) return refuse("needs_member", "The order could not be settled.");
  // The kernel booked a new Purchase because it would not use the target.
  if (result.kind === "created_from_order" && result.purchaseId !== target)
    return refuse(
      "needs_member",
      "Cubby could not match this order to the purchase by date, total and account, or a member edited its spending.",
    );
  if (
    "purchaseId" in result &&
    result.purchaseId &&
    result.purchaseId !== target
  )
    return refuse(
      "different_purchase",
      "Cubby matches this order to another purchase.",
    );
  switch (result.kind) {
    case "enriched_bank_purchase":
      return result.createdExpenseIds;
    case "created_from_order":
      return wasEmpty
        ? result.createdExpenseIds
        : refuse("needs_member", "The recorded items need a member's review.");
    case "ambiguous":
      return refuse(
        "several_matches",
        "Several purchases match this order, so a member must choose.",
      );
    case "conservation_mismatch":
      return refuse(
        "total_differs",
        "The order does not add up to what this purchase paid.",
      );
    default:
      return refuse(
        "needs_member",
        outcome.error ??
          "The recorded spending was edited or needs a member's review.",
      );
  }
}

/** Blind reread when the first reading contradicts its own total. */
export const ORDER_REREAD_FEATURE = {
  ...BROWSER_ORDER_EXTRACTION_FEATURE,
  tier: "quality" as const,
  model: MODEL_FOR_TIER.quality,
};

/** One question to a model, under the Run's funding and stop rules. */
async function askModel<T>(
  feature: AiStructuredFeature<T>,
  request: AiChatRequest,
  { includedOnly, again, beforeSend, ...owner }: Parameters<OrderReader>[1],
) {
  let model: string = feature.model;
  const admit = async () => {
    const route = includedOnly ? "included_cover" : "paid";
    await assertCoordinatorSend(owner.db, owner.runId, route);
    await beforeSend();
  };
  const answer = await runStructuredFeature<T>(feature, request, {
    ...owner,
    operation: "run.itemizePurchase.read",
    interactive: true,
    // `readPageOnce` owns the durable reading of a page.
    ownAsk: true,
    // No cache may answer the second ask.
    ...(again
      ? {
          minTier: ORDER_REREAD_FEATURE.tier,
          force: true,
          applicationCache: false,
        }
      : {}),
    // Credits and the plan are asked before a paid route is.
    beforeIncludedRequest: admit,
    ...(includedOnly
      ? { funding: "included" as const }
      : { beforePaidRequest: admit }),
    onAnswered: (answered) => {
      model = answered;
    },
  });
  return { answer, model };
}

/** The second reader: the order extraction every Chrome clip uses. */
const readClipOrder: OrderReader = async (page, owner) => {
  const feature = owner.again
    ? ORDER_REREAD_FEATURE
    : BROWSER_ORDER_EXTRACTION_FEATURE;
  const { answer, model } = await askModel<AnsweredOrder>(
    page.asks ? { ...feature, schema: linkedReceiptSchema } : feature,
    BROWSER_ORDER_EXTRACTION_FEATURE.request(page),
    owner,
  );
  return { order: answer, model };
};

/** Which item of one list is which of the other. It is given no prices. */
const pairNames = async (
  claimed: string[],
  read: string[],
  owner: Parameters<OrderReader>[1],
) =>
  (
    await askModel(
      ITEM_PAIRS_FEATURE,
      ITEM_PAIRS_FEATURE.request(claimed, read),
      owner,
    )
  ).answer.pairs;

/** Its own lines and charges are not its own total. A refund, a split tender, a
 * missing amount, a discount its prices contain or a doubt it names can each
 * explain that, so those stand. */
const contradictsItself = (order: BrowserExtractedOrder) =>
  conservationRefusal(order) === "sum_mismatch" &&
  !includedDiscount(order) &&
  !order.refunds.length &&
  !order.warnings.length &&
  order.tender !== "split_or_stored_value";
/** Two reads must fit in the 180 seconds Pi waits for the tool. */
const REREAD_WITHIN_MS = 60_000;

const unreadable = (
  error: unknown,
  { runId, commandId }: { runId: RunId; commandId: string | null },
) => {
  log.warn("second reading unavailable", { runId, commandId, error });
  return refuse(
    "reader_unavailable",
    "The page could not be read a second time, so nothing was booked. Try the same request again later.",
  );
};

/**
 * One reading per page per Run, however often the Run read that page. A
 * corrected claim is held to the reading already made, so nothing is gained
 * by asking again. Only a reading that contradicts itself is replaced, once,
 * by whatever the second one says. A doubt about the mail itself stands.
 */
async function readPageOnce(
  db: Database,
  { page, commandId, ...owner }: Extract<Plan, { page: unknown }>,
  read: OrderReader,
): Promise<OrderReading> {
  const { runId } = owner;
  try {
    return await executeLeasedOperation(
      db,
      {
        runId,
        operationId: `order-reading:${digestValue(page)}`,
        kind: ORDER_READING,
        payload: { page: digestValue(page) },
      },
      async () => {
        const started = Date.now();
        const first = await read(page, { db, ...owner });
        return contradictsItself(first.order) &&
          (!page.asks || isAllYes(first.order.answers)) &&
          Date.now() - started < REREAD_WITHIN_MS
          ? read(page, { db, ...owner, again: true })
          : first;
      },
    );
  } catch (error) {
    return unreadable(error, { runId, commandId });
  }
}

/** Compare the items of both readings of a linked mail before the write, as it
 * can take a model. The write refuses a doubt, and compares any other page. */
async function checkItems(
  db: Database,
  { page, commandId, ...owner }: Extract<Plan, { page: unknown }>,
  claim: ItemizePurchaseRequest["order"],
  order: AnsweredOrder,
  pair: typeof pairNames,
): Promise<AnsweredOrder["lines"]> {
  if (!page.asks || !isAllYes(order.answers)) return [];
  const [own, other] = [claimAsExtraction(claim), order].map(
    (given) =>
      withWholePayment({ ...given, total: given.total ?? claim.total }).lines,
  ) as [typeof order.lines, typeof order.lines];
  const titles = (lines: typeof own) => lines.map(({ title }) => title);
  return checkSameItems(own, other, page.compactText, () =>
    pair(titles(own), titles(other), { db, ...owner }).catch((error: unknown) =>
      unreadable(error, { runId: owner.runId, commandId }),
    ),
  );
}

/**
 * Replace a Purchase's bank placeholder with the item lines printed on a page
 * this Run already read. The agent's reading is only a claim. A second reader
 * that never sees it must give the same order, the settlement kernel matches
 * that order, and the match must be the Run's target with every recorded cent
 * unchanged. Anything else rolls back, the order evidence included.
 *
 * The second reading runs outside every transaction and lock.
 */
export async function itemizePurchase(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: ItemizePurchaseRequest,
  deps: {
    read?: OrderReader;
    pair?: typeof pairNames;
    readPdf?: Parameters<typeof loadOrderMails>[2];
    settle?: typeof settleOrderEvidence;
    wait?: (ms: number) => Promise<void>;
  } = {},
): Promise<ItemizePurchaseResult> {
  try {
    const mails = request.emailShortcode
      ? await loadOrderMails(
          (work) =>
            enter(db, async (tx, dispatch) =>
              work(tx, await lockTarget(tx, actor, dispatch, request)),
            ),
          request.emailShortcode,
          deps.readPdf,
        )
      : [];
    const plan = await enter(db, async (tx, dispatch): Promise<Plan> => {
      const checked = await checkClaim(tx, dispatch, request, () =>
        checkRequest(tx, actor, dispatch, request, mails),
      );
      // Returned, not thrown, so that the count of claims is kept.
      if (checked instanceof ItemizationRefused) return { refusal: checked };
      if (checked.replay) return { replay: checked.replay };
      const { loaded, bundle, commandId } = checked;
      return {
        page: bundle,
        commandId,
        runId: dispatch.runId,
        includedOnly:
          "includedOnly" in loaded.input && loaded.input.includedOnly === true,
        beforeSend: async () => {
          if (!(await mayContinue(db, loaded)))
            throw repairUnauthorized("This repair Run may not continue.");
        },
      };
    });
    if ("refusal" in plan) throw plan.refusal;
    if ("replay" in plan) return plan.replay;
    const reading = await readPageOnce(db, plan, deps.read ?? readClipOrder);
    const items = await checkItems(
      db,
      plan,
      request.order,
      reading.order,
      deps.pair ?? pairNames,
    );
    return await withRetriedMoneyLock(
      db,
      (locked) =>
        enter(locked, (tx, dispatch) =>
          writeItemization(tx, actor, dispatch, request, {
            reading: { ...reading, pageDigest: digestValue(plan.page) },
            items,
            mails,
            settle: deps.settle ?? settleOrderEvidence,
          }),
        ),
      deps,
    );
  } catch (error) {
    if (!(error instanceof ItemizationRefused)) throw error;
    const { reason, detail, field } = error;
    return { status: "refused", reason, detail, ...(field ? { field } : {}) };
  }
}
type Plan =
  | { refusal: ItemizationRefused }
  | { replay: ItemizePurchaseResult }
  | {
      page: BrowserClipBundle;
      commandId: string | null;
      runId: RunId;
      includedOnly: boolean;
      beforeSend: () => Promise<void>;
    };

const ORDER_CLAIM = "browser.order_claim";
const orderClaim = z.object({ source: z.string(), correctable: z.boolean() });
/** What a claim can get wrong without a doubt about which order it is, or how
 * it was paid. */
const CORRECTABLE = new Set<string | undefined>([
  "orderedAt",
  "total",
  "subtotal",
  "lines",
  "charges",
  "answers",
] satisfies ItemizationField[]);

/**
 * A Run makes one claim about a purchase. It may correct that claim once, for
 * the same page or mail, when it was refused for what it says itself, before
 * the second reader was asked: so no answer to a correction can tell what that
 * reader said. The caller holds the Run's lock. The same order can be sent
 * again at any time, which only repeats its answer.
 */
async function checkClaim<T extends { replay?: unknown }>(
  tx: Database,
  { runId }: RepairDispatch,
  { pageRef, emailShortcode, purchaseShortcode, order }: ItemizePurchaseRequest,
  check: () => Promise<T>,
): Promise<T | ItemizationRefused> {
  const checked = await check().catch((error: unknown) => {
    if (error instanceof ItemizationRefused) return error;
    throw error;
  });
  if ("replay" in checked && checked.replay) return checked;
  const { reason, field }: Partial<ItemizationRefused> =
    checked instanceof ItemizationRefused ? checked : {};
  // Neither looks at the claim.
  if (reason === "stopped" || reason === "page_unusable") return checked;
  const source = pageRef ?? emailShortcode!;
  const claims = `order-claim:${purchaseShortcode}:`;
  const operationId = claims + digestValue(order);
  const others = await repositoryQueries(tx)
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        like(runOperation.operationId, `${claims}%`),
        ne(runOperation.operationId, operationId),
      ),
    );
  const [first, ...more] = others.map(({ result }) => orderClaim.parse(result));
  if (more.length || (first && !(first.correctable && first.source === source)))
    return new ItemizationRefused(
      "already_answered",
      "Cubby already answered this Run about this purchase and takes no other claim. Report that answer.",
    );
  await insertOperation(
    getDb(tx),
    {
      runId,
      operationId,
      kind: ORDER_CLAIM,
      inputFingerprint: operationId,
      state: "completed",
      result: {
        source,
        correctable:
          !first &&
          (reason === "does_not_add_up" || reason === "not_printed") &&
          CORRECTABLE.has(field),
      },
    },
    { ifAbsent: true },
  );
  return checked;
}

const TAKEN_BACK =
  "A member undid saving this order's page, or said it is not this purchase. Only the member can bring it back, by setting the order number again.";

const lockTarget = (
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  { purchaseShortcode, emailShortcode }: ItemizePurchaseRequest,
) =>
  lockRepairTarget(tx, actor, dispatch, purchaseShortcode, {
    capability: "itemize_purchase",
    verb: "itemized",
    byReceipt: !!emailShortcode,
  });

/** Whether the order on the page is the one its store confirmed to the member by
 * mail. That holds only until a payment is recorded, which then has to match. */
async function isConfirmedByMail(
  tx: Database,
  { loaded, target }: RepairScope,
  { total, orderedAt }: ItemizePurchaseRequest["order"],
  pages: Parameters<typeof provesTotal>[0],
) {
  const admitted = admittedByMail(loaded);
  if (!admitted || (await recordedPayments(tx, target.id)).length) return false;
  const confirmed = await orderConfirmation(tx, loaded.member, target);
  const totalMinor = moneyToMinor(total);
  if (
    confirmed?.digest !== admitted ||
    confirmed.total !== totalMinor ||
    confirmed.day !== orderedAt ||
    !provesTotal(pages, totalMinor)
  )
    refuse(
      "needs_member",
      "No payment is recorded yet, and this page does not show the very day and total of the store's confirmation mail.",
    );
  return true;
}

/** Everything that can be settled without the second reading. */
async function checkRequest(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  mails: readonly LoadedMail[],
  /** Only a write, under the money lock, may lock more than its target. */
  writing = false,
) {
  const scope = await lockTarget(tx, actor, dispatch, request);
  const { target } = scope;
  if (writing)
    await lockPossibleParts(tx, target.vendorId, tipAndRest(request.order));
  const { pageRef, emailShortcode, order } = request;
  const requestDigest = digestValue({ pageRef, emailShortcode, order });
  const receipts = await readItemizations(tx, target.id);
  const prior = receipts.find(
    ({ receipt }) =>
      receipt.runId === dispatch.runId &&
      receipt.requestKey === request.requestKey,
  );
  if (prior) {
    assertSameRequest(prior, requestDigest);
    return {
      replay: applied(target.shortcode, prior.receipt, true, prior.undone),
    };
  }
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped itemizing purchases from pages.");

  // A search found this number in the browser, whose login no mail proves.
  if (
    !pageRef &&
    !target.orderId &&
    isUnattended(scope.loaded.run) &&
    scope.loaded.input.targetGrantId
  )
    refuse(
      "needs_member",
      "Cubby found this order by itself, so only the order's own page can prove it.",
    );
  const cited = pageRef
    ? null
    : await citedOrderMail(
        tx,
        scope,
        request,
        mails,
        tipAndRest(order)[0],
        writing,
      );
  const read = pageRef ? await readRunPage(tx, scope, pageRef) : null;
  let page = cited?.page ?? read!.page;
  const { ledgerPartyId } = scope.loaded.member;
  const charge = cited
    ? cited.charge
    : await soleCharge(tx, target.id, ledgerPartyId);
  const checkMail = ({ pdfText }: NonNullable<typeof cited>) => {
    try {
      return checkLinkedMail(page, order);
    } catch (error) {
      if (!pdfText || !(error instanceof ItemizationRefused)) throw error;
      // The mail alone does not print this order. Its invoice may.
      const text = `${page.text}\n\nAttached PDF:\n${pdfText}`;
      page = {
        ...page,
        text,
        truncated: text.length > MAIL_READ_TEXT_MAX_BYTES,
      };
      return checkLinkedMail(page, order);
    }
  };
  const facts = cited?.vouched
    ? checkMail(cited)
    : checkStoredPage(
        page,
        order,
        read?.pages,
        cited?.receivedOn,
        charge?.amountMinor === moneyToMinor(order.total),
      );
  if (
    target.orderId &&
    normalizeOrderKey(target.orderId) !==
      normalizeOrderKey(request.order.orderId ?? "")
  )
    refuse("different_purchase", "This purchase has another order number.");
  if (
    !target.orderId &&
    (await isOrderTakenBack(tx, target, request.order.orderId))
  )
    refuse("needs_member", TAKEN_BACK);
  if (target.sourceCurrency)
    refuse("order_unclear", "This purchase was paid in a foreign currency.");

  const { account, vendor } = cited
    ? { account: null, vendor: cited.vendor }
    : await purchaseStore(tx, scope, page.finalUrl, refuse);
  // A mail is the member's own by its mailbox, whoever the browser is.
  const byMail =
    read !== null &&
    isUnattended(scope.loaded.run) &&
    (await isConfirmedByMail(tx, scope, order, read.pages));
  const card =
    read && isUnattended(scope.loaded.run) && !byMail
      ? (provenCard(read.pages, moneyToMinor(request.order.total)) ??
        refuse(
          "needs_member",
          "Nothing but this page shows whose login the browser has, and not every read of it clearly prints this total and the one card that paid it.",
          "payments",
        ))
      : null;
  return {
    ...scope,
    card,
    byMail,
    requestDigest,
    receipts,
    page,
    bundle: {
      ...bundleOf({
        pageUrl: page.finalUrl,
        title: page.title,
        compactText: page.text,
        tables: page.tables,
      }),
      readOn: page.observedAt.slice(0, 10),
      ...(cited && { mail: true as const }),
      ...(cited?.vouched && { asks: true as const }),
    },
    grantId: read?.grantId ?? null,
    commandId: read?.commandId ?? null,
    route: read?.route ?? null,
    mail: cited?.mail ?? null,
    mailedOn: cited?.receivedOn,
    mailLinked: cited?.linked,
    /** The day of the one final charge that vouches for the cited mail. A mail
     * from long after it, such as a renewal's, keeps its own. */
    chargedOn: !cited?.vouched
      ? null
      : charge?.paidAt &&
          plainDateDaysBetween(charge.paidAt, cited.receivedOn) <=
            ORDER_BANK_MATCH_WINDOW_DAYS
        ? charge.paidAt
        : cited.receivedOn,
    facts,
    account,
    vendor,
  };
}

/** A reading without a warning the server settled itself. Warnings are all that
 * lowers this reader's confidence. */
const withoutWarning = (read: BrowserExtractedOrder, settled: RegExp) => ({
  ...read,
  warnings: read.warnings.filter((warning) => !settled.test(warning)),
  confidence:
    read.warnings.length && read.warnings.every((one) => settled.test(one))
      ? ("high" as const)
      : read.confidence,
});
const NO_NUMBER =
  /^(?:the )?order (?:number|id) (?:is )?(?:missing|not (?:printed|shown))\.?$/iu;
const NO_TOTAL =
  /^(?:(?:the )?(?:printed )?(?:grand |order )?total (?:is )?(?:missing(?: or illegible)?|not (?:printed|shown))|no (?:grand |order )?total (?:is )?(?:printed|shown))\.?$/iu;

/** A plain receipt's one card payment is its total: the items equal its one
 * printed subtotal, the charges make up the rest, nothing is deducted, and it
 * prints no other card or amount. The bank's final charge must then match. A
 * total the reader gives and the mail does not print counts for nothing. */
function withPaidTotal(read: BrowserExtractedOrder, facts: PageFacts) {
  if (printsTotal(facts, read.total)) return read;
  const [paid, ...more] = read.payments;
  const order = { ...read, total: paid?.amount ?? null };
  if (
    paid?.tender !== "card" ||
    more.length ||
    facts.cardEndings.length > 1 ||
    conservationRefusal(order) ||
    [...read.lines, ...read.charges].some(({ amount }) => amount! < 0) ||
    !printsOnly(facts, order)
  )
    return { ...read, total: null };
  if (read.tender === "not_printed") order.tender = "single_payment";
  return withoutWarning(order, NO_TOTAL);
}

/** The reader leaves out an invoice's number and a day not printed. The
 * recorded number, and the received day, stand for them. */
const withMailFacts = (
  read: BrowserExtractedOrder,
  known: Pick<BrowserExtractedOrder, "orderId" | "orderedAt">,
  facts: PageFacts,
) => ({
  ...(!read.orderId && known.orderId && isLabelled(facts, known.orderId)
    ? { ...withoutWarning(read, NO_NUMBER), orderId: known.orderId }
    : read),
  orderedAt: read.orderedAt ?? known.orderedAt,
});

/**
 * Both readings of a linked mail whose whole order one final charge paid. The
 * bank says how much, in which currency and by what, so what the mail prints
 * of that is left out, and so is its subtotal. The order's day is the later one
 * the readers found, and each must fit the charge. Without one it is the charge's.
 */
function asCharged(
  claim: ItemizePurchaseRequest["order"],
  reading: AnsweredOrder,
  facts: PageFacts,
  {
    items,
    chargedOn,
    isNumberKnown,
  }: {
    items: AnsweredOrder["lines"];
    chargedOn: string;
    isNumberKnown: boolean;
  },
) {
  checkAnswers(reading.answers, "A second reading");
  const givenDays = [claim.orderedAt, reading.orderedAt]
    .flatMap((given) =>
      given
        ? (normalizeExtractedDate(given)?.slice(0, 10) ??
          refuse(
            "readings_disagree",
            "A reading's day is no date.",
            "orderedAt",
          ))
        : [],
    )
    .toSorted();
  const charged = (given: BrowserExtractedOrder) => ({
    ...withoutIncluded(
      withWholePayment({
        ...withoutWarning(withoutWarning(given, NO_NUMBER), NO_TOTAL),
        orderedAt: givenDays.at(-1) ?? chargedOn,
        currency: given.currency ?? "USD",
        total: given.total ?? claim.total,
        tender: paidOtherwise(given)
          ? "split_or_stored_value"
          : "single_payment",
        payments: [
          {
            tender: "card",
            label: "The linked charge",
            cardLastFour: null,
            amount: claim.total,
          },
        ],
      }),
      facts.lines,
      claim.subtotal,
    ),
    subtotal: null,
  });
  const [order, read] = [
    charged({ ...claimAsExtraction(claim), lines: items }),
    charged(reading),
  ];
  checkSameMoney(order, read, facts, isNumberKnown);
  return { order, read, givenDays, tenderInferred: false };
}

/** Both readings of a page, or of a mail that nothing vouches for. */
function asPrinted(
  claim: ItemizePurchaseRequest["order"],
  reading: BrowserExtractedOrder,
  facts: PageFacts,
  { mailedOn, orderId }: { mailedOn: string | null; orderId: string | null },
) {
  const isMail = mailedOn !== null;
  const order = withoutIncluded(
    claimAsExtraction({ ...claim, orderedAt: claim.orderedAt ?? mailedOn }),
    facts.lines,
  );
  const stated = isMail
    ? withMailFacts(
        withPaidTotal(reading, facts),
        { orderId, orderedAt: facts.yearInferred ? order.orderedAt : null },
        facts,
      )
    : reading;
  const read = withoutIncluded(
    withWholePayment(stated),
    facts.lines,
    order.subtotal,
  );
  const lacksPayment = checkReadingsAgree(order, read, facts, isMail);
  const lines = order.lines.map((line) => ({
    ...line,
    unit: sharedUnit(line, read.lines),
  }));
  return {
    order: { ...order, lines },
    read,
    lacksPayment,
    tenderInferred: [claim, reading].some(({ payments }) =>
      payments.some((payment) => payment.amount === null),
    ),
    totalEstimated:
      (isMail && !printsTotal(facts, reading.total)) ||
      [claim, stated].some(isOnlyEstimated),
  };
}

/** Only a linked mail's short number can differ from the claim's. */
async function checkShortNumber(
  tx: Database,
  targetId: PurchaseId,
  vendorIds: VendorId[],
  [own, short]: (string | null)[],
) {
  const key = normalizeOrderKey(short ?? "");
  if (!key || key === normalizeOrderKey(own ?? "")) return;
  const others = await repositoryQueries(tx).$count(
    purchase,
    and(
      ne(purchase.id, targetId),
      inArray(purchase.vendorId, vendorIds),
      eq(purchaseOrderKey, key),
      notDeleted(purchase),
    ),
  );
  if (others)
    refuse(
      "readings_disagree",
      "A second reading gives the order number of another purchase.",
      "orderId",
    );
}

async function writeItemization(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  {
    reading,
    items,
    mails,
    settle,
  }: {
    reading: OrderReading & { pageDigest: string };
    /** A linked mail's items, as `checkItems` found them in both readings. */
    items: AnsweredOrder["lines"];
    mails: readonly LoadedMail[];
    settle: typeof settleOrderEvidence;
  },
): Promise<ItemizePurchaseResult> {
  const checked = await checkRequest(tx, actor, dispatch, request, mails, true);
  if (checked.replay) return checked.replay;
  const {
    loaded,
    target,
    receipts,
    requestDigest,
    page,
    card,
    byMail,
    grantId,
    commandId,
    route,
    mail,
    mailedOn,
    mailLinked,
    chargedOn,
    facts,
    account,
    vendor,
  } = checked;
  const { member } = loaded;
  if (digestValue(checked.bundle) !== reading.pageDigest)
    refuse("page_unusable", "The stored page changed while it was read.");
  const { order, read, ...left } = chargedOn
    ? asCharged(request.order, reading.order, facts, {
        items,
        chargedOn,
        isNumberKnown: target.orderId !== null,
      })
    : asPrinted(request.order, reading.order, facts, {
        mailedOn: mailedOn ?? null,
        orderId: target.orderId,
      });
  await checkShortNumber(tx, target.id, vendor.vendorIds, [
    order.orderId,
    read.orderId,
  ]);

  const { orderId } = order;
  const sourceExternalKey = externalKeyOf(mail);
  const orderLocator = sourceExternalKey.slice(-128);
  const orderSubjects = [
    ...new Set([...vendor.vendorIds, target.vendorId]),
  ].flatMap((vendorId) => {
    const key = orderEventKey({
      vendorId,
      ledgerPartyId: member.ledgerPartyId,
      orderKey: sourceOrderKey({ vendorId, orderId, orderLocator }),
      sourceKind: "mail_message",
      sourceExternalKey,
      sourceClaimId: null,
      extraction: { candidate: { orderId } },
    });
    return [key, `purchaseEvent:${key}`];
  });
  orderSubjects.push(`purchase:${target.id}`);
  const before = await loadItemizationGraph(tx, target.id, orderSubjects);
  if (before.expenses.some((line) => line.lineBasis === "item_line"))
    refuse("already_itemized", "This purchase already has its items.");
  const totalMinor = moneyToMinor(request.order.total);
  let namesAccount = true;
  let paidInFull = false;
  const checkMoney = async (graph: ItemizationGraph) => {
    const recorded = checkRecordedMoney(graph, totalMinor);
    ({ namesAccount, paidInFull } = await checkRecordedPayment(
      tx,
      target,
      {
        cardEndings: facts.cardEndings,
        yearInferred: facts.yearInferred,
        mailedOn,
        mailLinked,
        vouched: chargedOn !== null,
        ...left,
        tenderInferred: !byMail && left.tenderInferred,
        proof: card
          ? {
              cardAgreed: readingsGiveCard(card, [order, read]),
              ledgerPartyId: member.ledgerPartyId,
            }
          : null,
      },
      { orderedAt: order.orderedAt!, totalMinor },
    ));
    // No card shows yet that the login is the member's alone.
    if (byMail) namesAccount = false;
    return recorded || target.orderId !== null;
  };
  // Both readings agree on the tip by now. A Purchase that recorded only it, or
  // only the rest, has its money checked once the other part has joined it.
  const [line, ...more] = before.expenses.map((e) => String(e.costMinor));
  const split = tipAndRest(request.order);
  const isPart = !more.length && split.some((part) => String(part) === line);
  if (isPart && isUnattended(loaded.run))
    refuse(
      "needs_member",
      "The store charged this order's tip apart, and Cubby started this Run by itself, so a member must ask for it.",
      "payments",
    );
  const amounts = isPart ? split : null;
  const corroborated = amounts !== null || (await checkMoney(before));
  // Both readings must be fit to book, though only the claim is booked.
  const gates = [order, read].flatMap((candidate) => [
    ...previewOnlyReasons(candidate),
    ...autoSettleDecision({
      conservation: conservationRefusal(candidate),
      vendor: "resolved",
      // One final charge of the whole total stands for a payment not given.
      tenderClean: candidate.payments.length
        ? tenderClean(candidate, paidInFull || chargedOn !== null)
        : lacksOnlyPaidAmount(candidate),
      corroboratedByLedger: corroborated,
      confidence: candidate.confidence,
      warnings: candidate.warnings,
      refundPresent: candidate.refunds.length > 0,
    }).reasons,
  ]);
  if (gates.length)
    refuse(
      "order_unclear",
      `The order cannot be booked from this page: ${[...new Set(gates)].join(", ")}.`,
    );

  // The same locks and conflict checks as a Chrome clip of this order.
  const captured = account && toBinding(member, account);
  const binding: StoreBinding = captured ?? { ...member, ...vendor };

  const { externalKey, alternateExternalKeys } = mail
    ? { externalKey: mail.externalKey, alternateExternalKeys: [] }
    : await captureKeys(
        { pageUrl: page.finalUrl },
        normalizeBrowserDomain(page.finalUrl) ??
          refuse("wrong_store", "The page has no store address."),
        binding.vendorId,
        order.orderId,
      );
  if (
    await lockCapture(
      tx,
      captured,
      [
        ...vendor.vendorIds.map((vendorId) =>
          sourceOrderKey({ vendorId, orderId, orderLocator }),
        ),
        externalKey,
        ...alternateExternalKeys,
      ].toSorted(),
      grantId,
    )
  )
    throw repairUnauthorized(
      "The browser or its store account is no longer linked.",
    );
  if (
    await orderAccountConflict(
      tx,
      binding,
      sourceOrderKey({ vendorId: binding.vendorId, orderId, orderLocator }),
      orderId,
      externalKey,
      target.id,
    )
  )
    refuse(
      "account_conflict",
      "This order belongs to another member or merchant.",
    );
  const undone = receipts.find((entry) => entry.undone);
  const ownHolds = await ownUndoneHolds(tx, receipts);
  const holds = await findUnreleasedHolds(tx, member, {
    vendorIds: vendor.vendorIds,
    externalKey,
    alternateExternalKeys,
    orderId: order.orderId,
    aliases: await replayAliases([page.url, page.finalUrl], [order.orderId]),
    exceptIds: ownHolds,
  });
  const undoneScope = {
    vendorIds: [...vendor.vendorIds, target.vendorId],
    ledgerPartyId: member.ledgerPartyId,
    candidate: { orderId },
  };
  const booking = { totalMinor, date: order.orderedAt };
  // A member may ask again for what they took back. Cubby alone never does.
  if (
    isUnattended(loaded.run) &&
    (await matchUndoneOrder(tx, {
      ...undoneScope,
      booking,
      hasMemberTarget: false,
      linkedPurchaseId: target.id,
    }))
  )
    refuse(
      "held",
      "This is an order whose items a member took back. Only the member can settle it.",
    );
  refuseUnlessAgreeing(holds, order);

  // This explicit request answers the member's earlier undo of this order.
  if (undone) await releaseUndoneItemization(tx, actor, undone.receipt);
  await releaseUndoneOrder(tx, actor, undoneScope, undefined, {
    ...booking,
    linkedPurchaseId: target.id,
  });

  const closedQuestions = await watchNeedsYouQuestions(tx, [target.id]);
  let [others, parties] = await Promise.all([
    digestOtherPurchases(tx, target.id),
    splitShares(tx, before),
  ]);
  const capture = () =>
    recordCapture(tx, actor, member.ledgerPartyId, binding, order, {
      externalKey,
      run: loaded.run.shortcode,
      namesAccount,
      mail,
      route,
      purchaseId: target.id,
    });
  let observation = await capture();
  // The very page an undo or a member's review held: this request releases
  // that hold, and the evidence is then filed under the order as any other.
  // It replaces an older read of the same page, which books nothing.
  const heldPage = holds.filter(
    (copy) =>
      copy.sourceExternalKey === observation?.sourceExternalKey &&
      copy.createdAt <= observation.createdAt,
  );
  if (observation && ownHolds.includes(observation.id))
    await releaseHold(tx, actor, observation);
  const settled = await Promise.all(
    heldPage.map(async (copy) => (await settleHold(tx, copy)).settled),
  );
  if (observation && isBrowserReviewHeld(observation.extraction))
    observation = await capture();
  if (!observation || isBrowserReviewHeld(observation.extraction))
    return refuse("needs_member", "The order needs a member's review.");

  const parts = await joinItemizationParts(tx, actor, observation, {
    target,
    orderSubjects,
    amounts,
    cardLastFour: facts.cardEndings.length === 1 ? facts.cardEndings[0]! : "",
  });
  if (parts && "refused" in parts) return refuse(parts.refused, parts.detail);
  let placeholderId = editablePlaceholder(before)?.id;
  let sharing = splitShares;
  if (parts) {
    sharing = partyCents;
    ({ others, parties } = parts);
    ({ placeholderId } = parts.joined);
    await checkMoney(await loadItemizationGraph(tx, target.id, orderSubjects));
  }
  const partIds = parts?.purchaseIds ?? [];
  for (const id of partIds)
    if (await isOrderTakenBack(tx, { id, orderId: null }, order.orderId))
      refuse("needs_member", TAKEN_BACK);

  const [outcome] = await settle(tx, [observation], {
    actor,
    placeholderId,
    askedPurchaseId: target.id,
  });
  const createdExpenseIds = settledLines(
    outcome,
    target.id,
    before.expenses.length === 0,
  );
  await moveMemberCategory(tx, actor, dispatch.runId, target, before);
  for (const copy of holds)
    if (!heldPage.includes(copy))
      settled.push(
        (await linkHeldCopy(tx, actor, copy, target.id)) ??
          refuse("held", `${heldSince(copy)} cannot be linked to this order.`),
      );
  if (mail) await reconcileEmail(tx, mail.emailId);
  const after = await loadItemizationGraph(
    tx,
    target.id,
    orderSubjects,
    partIds,
  );
  checkRecordedMoney(after, totalMinor);
  if (others !== (await digestOtherPurchases(tx, target.id, ...partIds)))
    refuse("different_purchase", "Booking this would change another purchase.");
  if (before.expenses.length && parties !== (await sharing(tx, after)))
    refuse(
      "needs_member",
      "Booking this would change how the purchase is shared between people.",
    );
  const receipt = await recordItemization(tx, actor, {
    runId: dispatch.runId,
    requestKey: request.requestKey,
    requestDigest,
    pageRef: request.pageRef ?? null,
    commandId,
    mail,
    claimModel: loaded.run.coordinatorModel,
    readerModel: reading.model,
    readingDigest: digestValue(reading.order),
    includedDiscount: order.included ?? read.included,
    generation: checked.generation,
    observationId: observation.id,
    effectiveVendorId: target.vendorId,
    createdExpenseIds: [...createdExpenseIds],
    purchaseId: target.id,
    heldCopies: settled,
    closedQuestions: await closedQuestions(),
    closedReviews: await closeOrderSourceReviews(tx, target.id, {
      externalKey: observation.sourceExternalKey,
      checksum: observation.checksum,
    }),
    orderSubjects,
    before: parts?.before ?? before,
    after,
    joined: parts?.joined ?? null,
  });
  if (!receipt)
    return refuse(
      "needs_member",
      "Booking this would change more than the placeholder and could not be undone.",
    );
  await repositoryQueries(tx)
    .update(runTable)
    .set({ updated: sql`${runTable.updated} + 1` })
    .where(eq(runTable.id, dispatch.runId));
  return applied(target.shortcode, receipt, false, false);
}

/** A placeholder is its Purchase's only spending. */
const placeholderOf = ({ expenses }: ItemizationGraph) =>
  expenses.length === 1 ? expenses[0] : undefined;

/** The items take over no project here, so a line that has one stays protected. */
const editablePlaceholder = (graph: ItemizationGraph) => {
  const placeholder = placeholderOf(graph);
  return placeholder?.projectId ? undefined : placeholder;
};

/** The category a member chose for the placeholder becomes its Purchase's own,
 * which the items inherit. Settlement refused one that anyone else chose. The
 * Run decides it, also when a member calls, so that undo can tell it from a
 * choice the member makes later. */
async function moveMemberCategory(
  tx: Database,
  actor: ActorContext,
  runId: RunId,
  target: typeof purchase.$inferSelect,
  before: ItemizationGraph,
) {
  const placeholder = placeholderOf(before);
  const isChosen = before.decisions.some(
    ({ subject, slot, kind }) =>
      subject === `expense:${placeholder?.id}` &&
      slot === "spendingCategoryId" &&
      kind === "set",
  );
  if (!placeholder || !isChosen) return;
  // No item inherits a category that only a statement gave the Purchase.
  const own =
    target.spendingCategoryOrigin === "source"
      ? null
      : target.spendingCategoryId;
  const isOther = own !== null && own !== placeholder.spendingCategoryId;
  if (own && !isOther && target.spendingCategoryOrigin === "manual") return;
  const [chosen] = await repositoryQueries(tx)
    .select({ shortcode: spendingCategory.shortcode })
    .from(spendingCategory)
    .where(
      and(
        sql`${spendingCategory.id}::text = ${placeholder.spendingCategoryId}`,
        notDeleted(spendingCategory),
      ),
    );
  if (isOther || !chosen)
    return refuse(
      "needs_member",
      "The category a member chose for this charge was deleted, or the purchase has another.",
    );
  try {
    await updatePurchase(
      tx,
      parseShortcodeFor("purchase", target.shortcode),
      {
        spendingCategoryId: parseShortcodeFor(
          "spendingCategory",
          chosen.shortcode,
        ),
      },
      { ...actor, runId: actor.runId ?? runId },
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    refuse(
      "needs_member",
      `The category a member chose for this charge does not fit its items: ${error.message}`,
    );
  }
}

const heldSince = (copy: HeldCopy) =>
  `The receipt held for a member's review since ${copy.createdAt.toISOString().slice(0, 10)}`;

/** The proven page settles the order's held copies. Refuses, naming the
 * receipt and why, when one disagrees or is held for its member. */
function refuseUnlessAgreeing(
  copies: readonly HeldCopy[],
  order: ReturnType<typeof claimAsExtraction>,
) {
  const candidate = {
    ...order,
    printedGrandTotal: order.total,
    payments: order.payments.flatMap(({ amount, cardLastFour }) =>
      amount === null
        ? []
        : { amount, cardLastFour: cardLastFour ?? undefined },
    ),
  };
  for (const copy of copies) {
    const differing = heldCopyDifferences(copy, candidate).join(", ");
    const kept = memberReasons(copy).join(", ");
    if (differing || kept)
      refuse(
        "held",
        `${heldSince(copy)} ${differing ? `differs from this page in: ${differing}` : `is held for: ${kept}`}.`,
      );
  }
}
type HeldCopy = Awaited<ReturnType<typeof findUnreleasedHolds>>[number];

const applied = (
  purchaseShortcode: string,
  receipt: { receiptRef: string; expenseShortcodes: readonly string[] },
  replayed: boolean,
  undone: boolean,
): ItemizePurchaseResult => ({
  status: "applied",
  receiptRef: receipt.receiptRef,
  purchaseShortcode: parseShortcodeFor("purchase", purchaseShortcode),
  expenseShortcodes: receipt.expenseShortcodes.map((code) =>
    parseShortcodeFor("expense", code),
  ),
  replayed,
  undone,
});
