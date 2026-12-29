import { normalizeBrowserDomain } from "@cubby/schemas/browser-companion";
import type { CaptureRefusal } from "@cubby/schemas/capture-refusal";
import type { ActorContext } from "@cubby/schemas/context";
import type { EvidenceRoute } from "@cubby/schemas/data-sources";
import { ORDER_BANK_MATCH_WINDOW_DAYS } from "@cubby/schemas/financial-transaction";
import {
  parseEntityId,
  parseShortcodeFor,
  type LedgerPartyId,
  type PurchaseId,
  type RunId,
  type VendorId,
} from "@cubby/schemas/identifiers";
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

import { emailPurchaseAssociationsSql } from "~/domains/email/server/repo/email-sql";
import { reconcileEmail } from "~/domains/email/server/repo/reconcile-email";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import { watchNeedsYouQuestions } from "~/domains/needs-you/server/repo/needs-you";
import { readMadeProducts } from "~/domains/product/server/repo/repair-products";
import { ingestRetailerCapture } from "~/domains/purchase-import/server/operations/ingest-retailer-capture";
import { assertCoordinatorSend } from "~/domains/purchase-import/server/service/execution-transport";
import { normalizeOrderKey } from "~/domains/purchase-money/server/policy/order-identity";
import { orderEventKey } from "~/domains/purchase-money/server/policy/payment-keys";
import {
  digestOtherPurchases,
  joinItemizationParts,
  loadItemizationGraph,
  lockPossibleParts,
  readItemizations,
  partyCents,
  recordItemization,
  runItemizations,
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
  orderMailEvent,
  purchase,
  run as runTable,
  runOperation,
  spendingCategory,
} from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { AppError } from "~/server/errors/app-error";
import { withAuditReceipts } from "~/server/generic/audit-log/repo/audit-receipts";
import { createLogger } from "~/server/observability/log";

import {
  captureInputFromExtraction,
  claimAsExtraction,
  conservationRefusal,
  doubtsPayment,
  includedDiscount,
  isOnlyEstimated,
  previewOnlyReasons,
  settlementDoubts,
  paidOtherwise,
  withWholePayment,
  type LineLinks,
} from "../policy/ai-receipt-extraction";
import { ClipRefusal } from "../policy/clip-refusal";
import { pairMutuallyUnique } from "../policy/pair-lines";
import {
  agreedOptions,
  legacyItemText,
  checkAnswers,
  checkPrintedOrder,
  checkReceiptMail,
  checkReadingsAgree,
  checkSameItems,
  checkSameMoney,
  checkStoredPage,
  isAllYes,
  ItemizationRefused,
  type PageFacts,
  provenCard,
  provesTotal,
  readingsGiveCard,
  refuse,
  otherMasks,
  pagesForReader,
  withoutIncluded,
} from "../policy/printed-order";
import { carriesNumber, isUnattended } from "../policy/unattended-repair";
import {
  GrantFenceError,
  toBinding,
  type CaptureBinding,
} from "../repo/grants";
import {
  type findUnreleasedHolds,
  heldCopyDifferences,
  linkHeldCopy,
  memberReasons,
  releaseHold,
  settleHold,
} from "../repo/held-receipts";
import { repairWritesEnabled } from "../repo/itemization-switch";
import {
  citedMailShortcodes,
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
import { orderWithSiblingMerchant } from "../repo/store-resolver";
import {
  enrichSavedOrder,
  matchSavedOrder,
  type MatchedOrder,
  type SavingBrowser,
} from "./book-saved-order";
import {
  bundleOf,
  captureKeys,
  replayAliases,
  resolveEvidenceBindings,
  titlesMatch,
} from "./clip-handler";
import { openBooking, type BookingAuthority } from "./open-booking";
import {
  admittedByMail,
  assertSameRequest,
  lockRepairRun,
  lockRepairTarget,
  namesNoPurchase,
  purchaseStore,
  readRunPage,
  repairUnauthorized,
  type EnterRepair,
  type RepairDispatch,
  type RepairScope,
} from "./repair-target";
import { savedOrderEvidence } from "./saved-order-page";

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
      "unclear_evidence",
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

/** The one line that is exactly an item's title, with up to four lines below it
 * in its section of the page. Nothing when no line or several are. */
function textAtTitle(text: string, titles: readonly string[]) {
  const spaced = (value: string) => value.replace(/\s+/gu, " ").trim();
  const own = new Set(titles.map(spaced));
  const rows = text.split("\n").map(spaced);
  const [at, ...others] = rows.flatMap((row, index) =>
    own.has(row) ? [index] : [],
  );
  if (at === undefined || others.length) return "";
  const near = rows.slice(at, at + 5);
  const end = near.indexOf("---");
  return legacyItemText(near.slice(0, end < 0 ? undefined : end));
}

/** The link, photo and SKU the page has for each line of the claim. Only the
 * second reader cites them, so a line gets those of the one line it can be
 * there, and the color and size that both read in its row. An order's one item
 * is the same in both readings under any title they agreed on, but a looser
 * title earns it no link. Only on a page without rows to cite can its text at
 * its title print a color or size. */
function citedLinks(
  { lines }: ReturnType<typeof claimAsExtraction>,
  read: BrowserExtractedOrder,
  page: Parameters<typeof savedOrderEvidence>[0],
  evidence: ReturnType<typeof savedOrderEvidence>,
): Map<number, LineLinks> {
  const { lineLinks, rowTexts } = resolveEvidenceBindings(
    read,
    evidence,
    normalizeBrowserDomain(page.finalUrl) ?? "",
    page.tables,
  );
  const { pairs } = pairMutuallyUnique(
    lines,
    read.lines,
    (own, other) =>
      own.amount === other.amount && titlesMatch(own.title, other.title),
  );
  const isOnly = lines.length === 1 && read.lines.length === 1;
  return new Map(
    [...(isOnly ? [[0, 0] as const] : pairs)].map(([own, other]) => {
      const [line, reading] = [lines[own]!, read.lines[other]!];
      const text =
        rowTexts.get(other) ??
        (isOnly &&
        !evidence &&
        !page.positions?.some(({ end }) => end !== undefined)
          ? textAtTitle(page.text, [line.title, reading.title])
          : "");
      const links = pairs.has(own) ? lineLinks.get(other) : undefined;
      return [
        own,
        { ...links, ...agreedOptions(line, reading, text) },
      ] as const;
    }),
  );
}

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
    /** All cited emails (primary + extras) for multi-mail product reuse and identity. */
    citedMails?: readonly CitedMail["mail"][];
    /** Composite checksum across all cited emails when proving from a multi-mail set. */
    mailChecksum?: string;
    /** How the Run's page was read, or null when a mail was cited. */
    route: EvidenceRoute | null;
    purchaseId: PurchaseId;
    lineLinks: ReadonlyMap<number, LineLinks>;
  },
) {
  const { mail, citedMails = mail ? [mail] : [], mailChecksum } = source;
  const multiMail = citedMails.length > 1;
  const { orders } = captureInputFromExtraction(order, {
    vendorShortcode: binding.vendorShortcode,
    vendorName: binding.vendorName,
    vendorAccountShortcode: source.namesAccount
      ? binding.vendorAccountShortcode
      : undefined,
    externalKey: source.externalKey,
    lineLinks: source.lineLinks,
  });
  const [captured] = orders;
  if (citedMails.length > 0 && captured) {
    // Keep each live Product a cited mail's own import gave an item, where one
    // line on either side has its title and amount. The one item of both needs
    // no title, which the import can word its own way, if it found the number.
    const mailTuples = sql.join(
      citedMails.map(
        (entry) => sql`(${entry.externalKey}::text, ${entry.checksum}::text)`,
      ),
      sql`, `,
    );
    const { rows } = await repositoryQueries(tx).execute<
      Record<string, unknown>
    >(sql`
      SELECT ${"existing"}::text AS kind, (own.n)::int - 1 AS "lineIndex", min(p.shortcode) AS "productId"
      FROM (SELECT DISTINCT ON ("sourceExternalKey") * FROM "SourceOrderObservation"
          WHERE "purchaseId" = ${source.purchaseId}
            AND ("sourceExternalKey", checksum) IN (${mailTuples})
          ORDER BY "sourceExternalKey", "createdAt" DESC) import
        CROSS JOIN jsonb_array_elements(import.extraction#>'{candidate,lines}') WITH ORDINALITY read(line, n)
        JOIN jsonb_array_elements(${JSON.stringify(captured.lines)}::jsonb) WITH ORDINALITY own(line, n)
          ON own.line->'amount' = read.line->'amount' AND (
            (own.line->>'title' = read.line->>'title'
              AND (SELECT count(*) FROM jsonb_array_elements(import.extraction#>'{candidate,lines}') dup WHERE dup->'amount' = read.line->'amount' AND dup->>'title' = read.line->>'title') = 1
              AND (SELECT count(*) FROM jsonb_array_elements(${JSON.stringify(captured.lines)}::jsonb) dup WHERE dup->'amount' = own.line->'amount' AND dup->>'title' = own.line->>'title') = 1)
            OR ${!multiMail && order.lines.length === 1} AND position('/order/' in import."orderKey") > 0 AND own.line->>'lineKind' = ${"principal"}
              AND read.line->>'lineKind' = ${"principal"}
              AND (SELECT count(*) FROM jsonb_array_elements(import.extraction#>'{candidate,lines}') item WHERE item->>'lineKind' = ${"principal"}) = 1)
        JOIN jsonb_array_elements(import."productBindings") bound
          ON (bound->>'lineIndex')::int = read.n - 1
          AND bound->>'productId' IS NOT NULL
        LEFT JOIN "Entity" e ON e.id = (bound->>'productId')::uuid
        LEFT JOIN "Product" p ON p.id = coalesce(e."mergedIntoId", e.id) AND ${notDeleted("p")}
      GROUP BY own.n
      HAVING count(DISTINCT p.id) = 1
        AND count(p.id) = count(*)`);
    captured.productResolutions = z.array(captureProductResolution).parse(rows);
  }
  const { items } = await ingestRetailerCapture(
    tx,
    actor,
    ledgerPartyId,
    { orders, runId: parseShortcodeFor("run", source.run) },
    {
      parkNothing: true,
      // For multi-mail bundles, keep `emailId: null` so `accepted-order-read`
      // never compares a composite checksum against one email's raw checksum.
      mail: mail
        ? {
            emailId: multiMail ? null : mail.emailId,
            checksum: mailChecksum ?? mail.checksum,
          }
        : undefined,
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
  allowPromotedNoop = false,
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
      "wrong_target",
      "Cubby matches this order to another purchase.",
    );
  switch (result.kind) {
    case "enriched_bank_purchase":
      return result.createdExpenseIds;
    case "created_from_order":
      return wasEmpty
        ? result.createdExpenseIds
        : refuse("needs_member", "The recorded items need a member's review.");
    case "noop":
      return allowPromotedNoop && result.purchaseId === target
        ? []
        : refuse(
            "needs_member",
            outcome.error ??
              "The recorded spending was edited or needs a member's review.",
          );
    case "ambiguous":
      return refuse(
        "unclear_evidence",
        "Several purchases match this order, so a member must choose.",
      );
    case "conservation_mismatch":
      return refuse(
        "unclear_evidence",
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
    { ...feature, schema: linkedReceiptSchema },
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
    "unavailable",
    "The page could not be read a second time, so nothing was booked. Try the same request again later.",
  );
};

/**
 * One reading per page per Run, however often the Run read that page. A
 * corrected claim is held to the reading already made, so nothing is gained
 * by asking again, nor by reading another page of the order in between. Only a
 * reading that contradicts itself is replaced, once, by whatever the second one
 * says. A doubt about the order itself stands.
 */
async function readPageOnce(
  db: Database,
  { page, commandId, ...owner }: Extract<Plan, { page: unknown }>,
  read: OrderReader,
): Promise<OrderReading> {
  const { runId } = owner;
  const { otherPages: _others, ...own } = page;
  try {
    return await executeLeasedOperation(
      db,
      {
        runId,
        operationId: `order-reading:${digestValue(own)}`,
        kind: ORDER_READING,
        payload: { page: digestValue(page) },
        // A reading that failed said nothing yet.
        retryFailedWithChangedInput: async () => true,
      },
      async () => {
        const started = Date.now();
        const first = await read(page, { db, ...owner });
        return contradictsItself(first.order) &&
          isAllYes(first.order.answers) &&
          Date.now() - started < REREAD_WITHIN_MS
          ? read(page, { db, ...owner, again: true })
          : first;
      },
    );
  } catch (error) {
    if (
      error instanceof AppError &&
      error.reason === "RUN_OPERATION_REPLAY_CONFLICT"
    )
      return refuse(
        "already_done",
        "This Run read more of this order after Cubby's second reader answered about it, and that reader is asked once. Report that answer.",
      );
    return unreadable(error, { runId, commandId });
  }
}

/** Compare the items of both readings of a mail before the write, as it
 * can take a model. The write refuses a doubt, and compares any other page. */
async function checkItems(
  db: Database,
  { page, commandId, ...owner }: Extract<Plan, { page: unknown }>,
  claim: ItemizePurchaseRequest["order"],
  order: AnsweredOrder,
  pair: typeof pairNames,
): Promise<AnsweredOrder["lines"]> {
  if (!page.mail || !isAllYes(order.answers)) return [];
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
 * A saved order page may name no Purchase. Settlement then finds the target
 * once both readings agree, and an order that cannot be booked is held.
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
    const citedCodes = citedMailShortcodes(request);
    const mails =
      citedCodes.length > 0
        ? await loadOrderMails(
            (work) =>
              enter(db, async (tx, dispatch) =>
                work(tx, await lockTarget(tx, actor, dispatch, request)),
              ),
            citedCodes,
            deps.readPdf,
          )
        : [];
    const plan = await enter(db, async (tx, dispatch): Promise<Plan> => {
      const checked = await checkClaim(tx, dispatch, request, async () =>
        request.purchaseShortcode
          ? await checkRequest(tx, actor, dispatch, request, mails)
          : await checkSavedOrder(tx, actor, dispatch, request),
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
    const evidence = {
      reading: { ...reading, pageDigest: digestValue(plan.page) },
      items,
      mails,
      settle: deps.settle ?? settleOrderEvidence,
    };
    if (!request.purchaseShortcode) {
      const written = await withRetriedMoneyLock(
        db,
        (locked) =>
          enter(locked, (tx, dispatch) =>
            writeSavedOrder(tx, actor, dispatch, request, evidence),
          ),
        deps,
      );
      return await addSavedLinks(db, actor, enter, request, written, plan);
    }
    return await withRetriedMoneyLock(
      db,
      (locked) =>
        enter(locked, (tx, dispatch) =>
          writeItemization(tx, actor, dispatch, request, evidence),
        ),
      deps,
    );
  } catch (error) {
    if (!(error instanceof ItemizationRefused)) throw error;
    const { reason, detail, field } = error;
    const isHeld =
      !request.purchaseShortcode &&
      isLeftOpen(error, request.order) &&
      (await withRetriedMoneyLock(
        db,
        (locked) =>
          enter(locked, (tx, dispatch) =>
            holdSavedOrder(tx, actor, dispatch, request, reason),
          ),
        deps,
      ));
    return {
      status: "refused",
      reason,
      detail: isHeld ? `${detail} ${KEPT}` : detail,
      ...(field ? { field } : {}),
    };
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
const orderClaim = z.object({
  source: z.string(),
  pageDigest: z.string().optional(),
  bundleDigest: z.string().optional(),
  correctable: z.boolean(),
  /** The same claim without its order number, which may follow it. */
  numberless: z.string().optional(),
});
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
 * reader said. The same claim may also follow without its order number, as only
 * stricter rules then apply. The caller holds the Run's lock.
 * The same order can be sent again at any time, which only repeats its answer.
 */
async function checkClaim<
  T extends { replay?: unknown; page?: unknown; bundle?: unknown },
>(
  tx: Database,
  { runId }: RepairDispatch,
  {
    pageRef,
    emailShortcode,
    emailShortcodes,
    purchaseShortcode,
    order,
  }: ItemizePurchaseRequest,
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
  if (reason === "stopped" || reason === "source_unusable") return checked;
  const source =
    pageRef ??
    (emailShortcodes
      ? `emails:${emailShortcodes.toSorted().join(",")}`
      : emailShortcode!);
  // Only an identical complete reader bundle, including other pages,
  // proves that another command retained the same evidence.
  const pageDigest =
    pageRef && !(checked instanceof ItemizationRefused) && checked.page
      ? digestValue(checked.page)
      : undefined;
  const bundleDigest =
    pageRef && !(checked instanceof ItemizationRefused) && checked.bundle
      ? digestValue(checked.bundle)
      : undefined;
  const sameReference = (prior: z.infer<typeof orderClaim>) =>
    prior.source === source &&
    (prior.pageDigest === undefined ||
      pageDigest === undefined ||
      prior.pageDigest === pageDigest);
  const sameSource = (prior: z.infer<typeof orderClaim>) =>
    sameReference(prior) ||
    (pageDigest !== undefined &&
      prior.pageDigest === pageDigest &&
      bundleDigest !== undefined &&
      prior.bundleDigest === bundleDigest);
  const claims = `order-claim:${purchaseShortcode ?? "saved-page"}:`;
  const operationId = claims + digestValue(order);
  const priorClaims = await repositoryQueries(tx)
    .select({ id: runOperation.operationId, result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        like(runOperation.operationId, `${claims}%`),
      ),
    );
  const exact = priorClaims.find(({ id }) => id === operationId);
  const refusedRepeat = () =>
    new ItemizationRefused(
      "already_done",
      "Cubby already answered this Run about this purchase and takes no other claim. Report that answer.",
    );
  if (exact)
    return sameSource(orderClaim.parse(exact.result))
      ? checked
      : refusedRepeat();
  const earlier = priorClaims.map(({ result }) => orderClaim.parse(result));
  const isFirst = !earlier.length;
  const mayFollow = earlier.some(
    (one) =>
      sameReference(one) &&
      (one.numberless === operationId ||
        (one.correctable && earlier.length === 1)),
  );
  if (!isFirst && !mayFollow) return refusedRepeat();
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
        pageDigest,
        bundleDigest,
        correctable:
          isFirst && reason === "claim_mismatch" && CORRECTABLE.has(field),
        numberless: claims + digestValue({ ...order, orderId: null }),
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
  {
    purchaseShortcode,
    emailShortcode,
    emailShortcodes,
  }: ItemizePurchaseRequest,
  matched?: PurchaseId,
) =>
  lockRepairTarget(tx, actor, dispatch, purchaseShortcode ?? "", {
    capability: "itemize_purchase",
    verb: "itemized",
    byReceipt: Boolean(emailShortcode || emailShortcodes?.length),
    matched,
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

/** All that the second reader is given: the page or mail, what the Run's other
 * pages say of the same order, and nothing of the claim. */
function readerBundle(
  page: Parameters<typeof pagesForReader>[0],
  pages: Parameters<typeof pagesForReader>[1] = [],
  orderId: string | null,
  isMail: boolean,
  evidenceDoc?: ReturnType<typeof savedOrderEvidence>,
  multiMail = false,
): BrowserClipBundle {
  const { own, others } = pagesForReader(page, pages, orderId ?? "");
  const bundled = (part: typeof own) =>
    bundleOf({ pageUrl: page.finalUrl, ...part });
  return {
    ...bundled({ ...own, ...(evidenceDoc && { evidenceDoc }) }),
    readOn: page.observedAt.slice(0, 10),
    questions: true,
    ...(isMail && { mail: true }),
    ...(multiMail && { multiMail: true }),
    ...(others.length && { otherPages: others.map(bundled) }),
  };
}

const itemizationRequestDigest = ({
  pageRef,
  emailShortcode,
  emailShortcodes,
  order,
}: ItemizePurchaseRequest) =>
  digestValue({
    pageRef,
    emailShortcode,
    ...(emailShortcodes ? { emailShortcodes: emailShortcodes.toSorted() } : {}),
    order,
  });

const resolveChargedOn = (
  cited: CitedMail | null,
  charge: Awaited<ReturnType<typeof soleCharge>> | null,
) => {
  if (!cited) return null;
  if (
    charge?.paidAt &&
    plainDateDaysBetween(charge.paidAt, cited.receivedOn) <=
      ORDER_BANK_MATCH_WINDOW_DAYS
  ) {
    return charge.paidAt;
  }
  return cited.receivedOn;
};

const citedMailFields = (cited: CitedMail | null) =>
  cited
    ? {
        mail: cited.mail,
        extraMails: cited.extraMails,
        sourceExternalKey: cited.sourceExternalKey,
        sourceChecksum: cited.sourceChecksum,
        mailedOn: cited.receivedOn,
        isTied: cited.isTied,
        multiMail: cited.multiMail,
      }
    : {
        mail: null,
        extraMails: [],
        sourceExternalKey: null,
        sourceChecksum: null,
        mailedOn: undefined,
        isTied: undefined,
        multiMail: false,
      };

const receiptExtraMails = (
  extraMails: readonly CitedMail["mail"][],
  createdMailEventIds: readonly string[],
) => ({
  ...(extraMails.length > 0 ? { extraMails } : {}),
  ...(createdMailEventIds.length > 0 ? { createdMailEventIds } : {}),
});

const citedEmailSubjects = (
  mail: CitedMail["mail"] | null,
  extraMails: readonly CitedMail["mail"][],
) =>
  mail && extraMails.length > 0
    ? [mail, ...extraMails].map((entry) => `email:${entry.emailId}`)
    : [];

/** Record reversible checksum-bound email links for multi-mail citations not yet linked to `purchaseId`. */
async function linkMultiMailCitations(
  tx: Database,
  actor: ActorContext,
  purchaseId: PurchaseId,
  orderId: string | null,
  observationId: string,
  mail: CitedMail["mail"] | null,
  extraMails: readonly CitedMail["mail"][],
): Promise<string[]> {
  if (!mail || extraMails.length === 0) return [];
  const citedMails = [mail, ...extraMails];
  const q = repositoryQueries(tx);
  const createdMailEventIds: string[] = [];
  for (const entry of citedMails) {
    const { rows: linked } = await q.execute<{ hit: number }>(sql`
      SELECT 1 AS hit FROM "Email", LATERAL (${emailPurchaseAssociationsSql(false, "ignore")}) assoc
      WHERE "Email".id = ${entry.emailId}::uuid AND assoc."purchaseId" = ${purchaseId}::uuid LIMIT 1`);
    if (linked.length > 0) continue;
    // Create a dedicated reversible event carrying this order's number rather
    // than reusing an arbitrary active event that may belong to another order
    // mentioned in the same email.
    const [inserted] = await q
      .insert(orderMailEvent)
      .values({
        orderMailId: entry.orderMailId,
        event: "other",
        orderId,
        sourceKey: `multi-mail:${observationId}:${entry.emailId}:${crypto.randomUUID()}`,
      })
      .returning({ id: orderMailEvent.id });
    const eventId = inserted!.id;
    createdMailEventIds.push(eventId);
    const slot = `link:${purchaseId}:${eventId}`;
    await q.insert(decision).values({
      channel: "assignment",
      subject: `email:${entry.emailId}`,
      slot,
      field: slot,
      kind: "set",
      value: {
        decision: "linked",
        eventId,
        purchaseId,
        originalId: entry.orderMailId,
        evidenceChecksum: entry.checksum,
        proposedBy: "heuristic",
        authority: "automatic",
        status: "resolved",
        active: true,
      },
      actorKind: "agent",
      actorId: actor.userId ?? actor.agentId ?? null,
    });
  }
  return createdMailEventIds;
}

async function closeCitedSourceReviews(
  tx: Database,
  purchaseId: PurchaseId,
  observation: { sourceExternalKey: string; checksum: string },
  mail: CitedMail["mail"] | null,
  extraMails: readonly CitedMail["mail"][],
) {
  const sources = [
    {
      externalKey: observation.sourceExternalKey,
      checksum: observation.checksum,
    },
    ...(mail
      ? [mail, ...extraMails].map(({ externalKey, checksum }) => ({
          externalKey,
          checksum,
        }))
      : []),
  ];
  const seen = new Set<string>();
  const closed = [];
  for (const source of sources) {
    const key = `${source.externalKey}\0${source.checksum}`;
    if (seen.has(key)) continue;
    seen.add(key);
    closed.push(...(await closeOrderSourceReviews(tx, purchaseId, source)));
  }
  return closed;
}

const reconcileCitedMails = async (
  tx: Database,
  mail: CitedMail["mail"] | null,
  extraMails: readonly CitedMail["mail"][],
) => {
  if (!mail) return;
  for (const entry of [mail, ...extraMails]) {
    await reconcileEmail(tx, entry.emailId);
  }
};

/** Everything that can be settled without the second reading. */
async function checkRequest(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  mails: readonly LoadedMail[],
  /** Only a write, under the money lock, may lock more than its target. */
  writing = false,
  matched?: PurchaseId,
) {
  const scope = await lockTarget(tx, actor, dispatch, request, matched);
  const { target } = scope;
  if (writing)
    await lockPossibleParts(tx, target.vendorId, tipAndRest(request.order));
  const { pageRef, order } = request;
  const requestDigest = itemizationRequestDigest(request);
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
  await refuseIfStopped(tx);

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
    : await citedOrderMail(tx, scope, request, mails, writing);
  const read = pageRef ? await readRunPage(tx, scope, pageRef) : null;
  const page = cited?.page ?? read!.page;
  const { ledgerPartyId } = scope.loaded.member;
  const charge =
    cited &&
    (await soleCharge(
      tx,
      target.id,
      ledgerPartyId,
      !isUnattended(scope.loaded.run) &&
        (target.purchaserOverrideId ?? target.vendorAccountId) !== null,
    ));
  const facts = cited
    ? checkReceiptMail(page, order)
    : checkStoredPage(page, order, read?.pages);
  if (cited && charge?.amountMinor !== moneyToMinor(order.total))
    refuse(
      "needs_member",
      "Cubby has no one final charge of this mail's total that paid for this purchase alone.",
      "payments",
    );
  if (
    target.orderId &&
    normalizeOrderKey(target.orderId) !==
      normalizeOrderKey(request.order.orderId ?? "")
  )
    refuse("wrong_target", "This purchase has another order number.");
  if (
    !target.orderId &&
    (await isOrderTakenBack(tx, target, request.order.orderId))
  )
    refuse("needs_member", TAKEN_BACK);
  if (target.sourceCurrency)
    refuse("unclear_evidence", "This purchase was paid in a foreign currency.");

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
  const evidence = read ? savedOrderEvidence(page, !matched) : undefined;
  const mailFields = citedMailFields(cited);
  return {
    ...scope,
    card,
    byMail,
    requestDigest,
    receipts,
    page,
    bundle: readerBundle(
      page,
      read?.pages,
      order.orderId,
      cited !== null,
      evidence,
      mailFields.multiMail,
    ),
    evidence,
    grantId: read?.grantId ?? null,
    commandId: read?.commandId ?? null,
    route: read?.route ?? null,
    pages: read?.pages ?? [],
    ...mailFields,
    /** The day of the one final charge that vouches for the cited mail. A mail
     * from long after it, such as a renewal's, keeps its own. */
    chargedOn: resolveChargedOn(cited, charge),
    facts,
    account,
    vendor,
  };
}

async function refuseIfStopped(tx: Database) {
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped itemizing purchases from pages.");
}

const KEPT = "Cubby kept the order for its member to review.";
/** Refusals that leave an order a member can settle. The others say nothing
 * about it, or can be answered by asking again. */
const LEFT_OPEN = new Set<CaptureRefusal>([
  "source_unusable",
  "unclear_evidence",
  "account_conflict",
  "wrong_target",
  "needs_member",
]);
/** An order without a number is never booked from a page. It is left open only
 * when that is all that was refused. */
const isLeftOpen = (
  { reason, field }: ItemizationRefused,
  { orderId }: ItemizePurchaseRequest["order"],
) =>
  orderId === null
    ? reason === "claim_mismatch" && field === "orderId"
    : LEFT_OPEN.has(reason);

/** The Run of a saved order page that names no Purchase, and that page. */
async function readSavedOrder(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  { pageRef }: ItemizePurchaseRequest,
) {
  const scope = await lockRepairRun(tx, actor, dispatch, {
    capability: "itemize_purchase",
    byReceipt: !pageRef,
  });
  const { input, member } = scope.loaded;
  if (!pageRef || !namesNoPurchase(input))
    throw repairUnauthorized("Name the purchase this Run may itemize.");
  const { authority, fingerprint, targetGrantId: grantId } = input;
  const enrichOnly = "enrichOnly" in input && input.enrichOnly === true;
  const browser: SavingBrowser = { grantId, member };
  return {
    ...scope,
    saved: { authority, fingerprint, enrichOnly },
    browser,
    read: () => readRunPage(tx, scope, pageRef),
  };
}

/** {@link checkRequest} while the order's Purchase is not known. */
async function checkSavedOrder(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
) {
  const { pageRef, emailShortcode, order, requestKey } = request;
  const scope = await readSavedOrder(tx, actor, dispatch, request);
  const prior = (await runItemizations(tx, dispatch.runId)).find(
    ({ entry }) => entry.receipt.requestKey === requestKey,
  );
  if (prior) {
    const { shortcode, entry } = prior;
    assertSameRequest(entry, digestValue({ pageRef, emailShortcode, order }));
    return { replay: applied(shortcode, entry.receipt, true, entry.undone) };
  }
  await refuseIfStopped(tx);
  const { page, pages, commandId } = await scope.read();
  const facts = checkStoredPage(page, order, pages);
  return {
    ...scope,
    page,
    commandId,
    facts,
    bundle: readerBundle(
      page,
      pages,
      order.orderId,
      false,
      savedOrderEvidence(page),
    ),
  };
}

type SavedWrite = {
  result: ItemizePurchaseResult;
  /** What may still get the links and photos of its page. */
  links?: {
    booked: MatchedOrder;
    browser: SavingBrowser;
    pageUrl: string;
    isAsked: boolean;
  };
};

/**
 * Book the verified order of a page that names no Purchase: settlement finds
 * the one, and {@link writeItemization} books it there as if it was named, but
 * for what only a member's own choice of a Purchase can bring back.
 */
async function writeSavedOrder(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  evidence: Parameters<typeof writeItemization>[4],
): Promise<SavedWrite> {
  const checked = await checkSavedOrder(tx, actor, dispatch, request);
  if (checked.replay) return { result: checked.replay };
  const { page, facts, saved, browser } = checked;
  const { reading } = evidence;
  if (digestValue(checked.bundle) !== reading.pageDigest)
    refuse("source_unusable", "The stored page changed while it was read.");
  // The second reader alone cites which link and photo belong to a line.
  const { read } = asPrinted(request.order, reading.order, facts, false);
  const booked = await matchSavedOrder(tx, actor, browser, {
    ...saved,
    page,
    order: read,
    printedCards: facts.cardEndings,
    runId: dispatch.runId,
  }).catch(refuseClip);
  const { kind, reviewReasons, purchaseShortcode } = booked;
  const isAsked = saved.enrichOnly && saved.authority === "member";
  const links = { booked, browser, pageUrl: page.finalUrl, isAsked };
  const refused = (
    reason: CaptureRefusal,
    detail: string,
  ): ItemizePurchaseResult => ({ status: "refused", reason, detail });
  if (kind === "unrecorded") {
    const [why = ""] = reviewReasons;
    return why.startsWith("vendor_")
      ? refuse("wrong_store", "The page is not on one store Cubby knows.")
      : refuse(
          why === "not_itemized" ? "needs_member" : "unclear_evidence",
          `The order cannot be booked from this page: ${reviewReasons.join(", ")}.`,
        );
  }
  if (kind === "held")
    return {
      result: refused("held", `${KEPT} Why: ${reviewReasons.join(", ")}.`),
    };
  if (kind !== "matched")
    return {
      result: refused(
        "already_done",
        `${purchaseShortcode} already has this order's items.`,
      ),
      links,
    };
  const purchaseId = parseEntityId("purchase", booked.purchaseId!);
  const result = await writeItemization(
    tx,
    actor,
    dispatch,
    request,
    evidence,
    {
      id: purchaseId,
      created: booked.created,
      orderLink: booked.orderLink,
      charge: booked.charge,
    },
  );
  return { result, links };
}

/** What booking a clip refuses, as this tool says it. */
function refuseClip(error: unknown): never {
  if (error instanceof ClipRefusal && error.code === "account_conflict")
    return refuse(error.code, error.message);
  if (error instanceof ClipRefusal || error instanceof GrantFenceError)
    throw repairUnauthorized(error.message);
  throw error;
}

/** Keep an order that was refused as evidence for its member. It has to be the
 * page's, is held as disputed whatever that finds, and no money moves. */
async function holdSavedOrder(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: ItemizePurchaseRequest,
  reason: CaptureRefusal,
): Promise<boolean> {
  const { saved, browser, read } = await readSavedOrder(
    tx,
    actor,
    dispatch,
    request,
  );
  if (saved.enrichOnly || !(await repairWritesEnabled(tx))) return false;
  const { page } = await read();
  const { order } = request;
  try {
    if (
      page.challenge.detected ||
      page.incomplete ||
      page.kind === "order_list"
    )
      return false;
    const { cardEndings } = checkPrintedOrder(page, order);
    const { kind } = await matchSavedOrder(tx, actor, browser, {
      ...saved,
      page,
      order: claimAsExtraction(order),
      dispute: reason,
      printedCards: cardEndings,
      runId: dispatch.runId,
    }).catch(refuseClip);
    return kind === "held";
  } catch (error) {
    if (error instanceof ItemizationRefused) return false;
    throw error;
  }
}

/** Give a booked order the links and photos of its page. The receipt stands
 * whatever becomes of them, and the member can ask for them again. What it adds
 * to an order booked just now goes when that booking is undone. */
async function addSavedLinks(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  { requestKey, pageRef }: ItemizePurchaseRequest,
  { result, links }: SavedWrite,
  { runId, commandId, beforeSend }: Extract<Plan, { page: unknown }>,
): Promise<ItemizePurchaseResult> {
  if (!links || !pageRef || !commandId) return result;
  const { booked, browser, pageUrl, isAsked } = links;
  try {
    await beforeSend();
    const added = await enrichSavedOrder(
      db,
      actor,
      browser,
      booked,
      {
        enter,
        requestKey,
        pageRef,
        commandId,
        ...(result.status === "applied" && { booking: result.receiptRef }),
      },
      { pageUrl, linkUnlinkedProducts: isAsked },
    );
    return isAsked &&
      added &&
      added.linkedProductsCount + added.enrichedProductsCount > 0
      ? {
          status: "enriched",
          purchaseShortcode: booked.purchaseShortcode!,
          linkedProducts: added.linkedProductsCount,
          enrichedProducts: added.enrichedProductsCount,
        }
      : result;
  } catch (error) {
    if (isAsked) throw error;
    log.warn("links of a booked order not added", { runId, commandId, error });
    return result;
  }
}

/** A reading without a warning the server settled itself. Warnings are all that
 * lowers this reader's confidence. */
const withoutWarning = (
  read: BrowserExtractedOrder,
  isSettled: (warning: string) => boolean,
) => ({
  ...read,
  warnings: read.warnings.filter((warning) => !isSettled(warning)),
  confidence:
    read.warnings.length && read.warnings.every(isSettled)
      ? ("high" as const)
      : read.confidence,
});
const NO_NUMBER =
  /^(?:the )?order (?:number|id) (?:is )?(?:missing|not (?:printed|shown))\.?$/iu;
const NO_TOTAL =
  /^(?:(?:the )?(?:printed )?(?:grand |order )?total (?:is )?(?:missing(?: or illegible)?|not (?:printed|shown))|no (?:grand |order )?total (?:is )?(?:printed|shown))\.?$/iu;

/**
 * Both readings of a mail whose whole order one final charge paid. The
 * bank says how much, in which currency and by what, so what the mail prints
 * of that is left out, and so is its subtotal. For the same reason the second
 * reader's warnings count only if they are about the payment. The order's day is
 * the later one the readers found, and each must fit the charge. Without one it is
 * the charge's. A day after the mail is no order's, but a show's or a trip's.
 */
function asCharged(
  claim: ItemizePurchaseRequest["order"],
  reading: AnsweredOrder,
  facts: PageFacts,
  {
    items,
    chargedOn,
    mailedOn = chargedOn,
    isNumberKnown,
  }: {
    items: AnsweredOrder["lines"];
    chargedOn: string;
    mailedOn: string | undefined;
    isNumberKnown: boolean;
  },
) {
  checkAnswers(reading.answers, "A second reading");
  const givenDays = [claim.orderedAt, reading.orderedAt]
    .flatMap((given) =>
      given
        ? (normalizeExtractedDate(given)?.slice(0, 10) ??
          refuse(
            "unclear_evidence",
            "A reading's day is no date.",
            "orderedAt",
          ))
        : [],
    )
    .toSorted();
  const charged = (given: BrowserExtractedOrder) => ({
    ...withoutIncluded(
      withWholePayment({
        ...given,
        orderedAt: givenDays.findLast((day) => day <= mailedOn) ?? chargedOn,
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
    charged(
      withoutWarning(
        { ...claimAsExtraction(claim), lines: items },
        (warning) => NO_NUMBER.test(warning) || NO_TOTAL.test(warning),
      ),
    ),
    charged(withoutWarning(reading, (warning) => !doubtsPayment(warning))),
  ];
  checkSameMoney(order, read, facts, isNumberKnown);
  const byWallet = [claim, reading].every(
    ({ payments }) =>
      payments.length > 0 &&
      payments.every(({ tender }) => tender === "wallet"),
  );
  return {
    order,
    read,
    givenDays,
    byWallet,
    otherMasks: otherMasks(facts, [claim, reading]),
    tenderInferred: false,
  };
}

/** Both readings of a page. At the address of the recorded order, the second one
 * may miss its number, which the page can call a transaction's. */
function asPrinted(
  claim: ItemizePurchaseRequest["order"],
  given: AnsweredOrder,
  facts: PageFacts,
  isOwnAddress: boolean,
) {
  checkAnswers(given.answers, "A second reading");
  const order = withoutIncluded(claimAsExtraction(claim), facts.lines);
  const reading =
    isOwnAddress && !given.orderId
      ? {
          ...withoutWarning(given, (warning) => NO_NUMBER.test(warning)),
          orderId: order.orderId,
        }
      : given;
  const read = withoutIncluded(
    withWholePayment(reading),
    facts.lines,
    order.subtotal,
  );
  const { lacksPayment, units } = checkReadingsAgree(order, read, facts);
  const lines = order.lines.map((line, index) => ({
    ...line,
    unit: units[index]!,
  }));
  return {
    order: { ...order, lines },
    read,
    lacksPayment,
    tenderInferred: [claim, reading].some(({ payments }) =>
      payments.some((payment) => payment.amount === null),
    ),
    totalEstimated: [claim, reading].some(isOnlyEstimated),
  };
}

/** The second reader's number of a mail may differ from the claim's. It must be
 * no other purchase's, and none that a member said is not this one's. */
async function checkOtherNumber(
  tx: Database,
  target: Parameters<typeof isOrderTakenBack>[1],
  vendorIds: VendorId[],
  [own, short]: (string | null)[],
) {
  const key = normalizeOrderKey(short ?? "");
  if (!key || key === normalizeOrderKey(own ?? "")) return;
  if (await isOrderTakenBack(tx, target, short))
    refuse("needs_member", TAKEN_BACK);
  const others = await repositoryQueries(tx).$count(
    purchase,
    and(
      ne(purchase.id, target.id),
      inArray(purchase.vendorId, vendorIds),
      eq(purchaseOrderKey, key),
      notDeleted(purchase),
    ),
  );
  if (others)
    refuse(
      "unclear_evidence",
      "A second reading gives the order number of another purchase.",
      "orderId",
    );
}

/** Only a member's own choice of a Purchase brings back what was undone. */
const bookingAuthority = (
  run: Parameters<typeof isUnattended>[0],
  matched: object | undefined,
): BookingAuthority =>
  isUnattended(run) ? "scheduled" : matched ? "passive" : "member";

type MatchedPurchase = { id: PurchaseId } & Pick<
  MatchedOrder,
  "created" | "orderLink" | "charge"
>;

/** A Purchase made for this claim has its number from the claim alone. */
const priorOrderNumber = (number: string | null, matched?: MatchedPurchase) =>
  matched?.created ? null : number;

function bookingReceipt(
  matched: MatchedPurchase | undefined,
  questions: NonNullable<
    Parameters<typeof recordItemization>[2]["closedQuestions"]
  >,
  captured: ReturnType<typeof toBinding> | null | undefined,
  madeProducts: Awaited<ReturnType<typeof readMadeProducts>>,
) {
  return {
    matchedStore: (matched && captured) ?? undefined,
    ...(madeProducts.length && { madeProducts }),
    createdPurchase: matched?.created,
    orderLink: matched?.orderLink,
    addedAllocationId: matched?.charge?.allocationId,
    closedQuestions: [
      ...(matched?.charge?.closedQuestions ?? []),
      ...questions,
    ],
  };
}

async function prepareItemizationCaptureOrder(
  tx: Database,
  input: {
    byMail: boolean;
    order: BrowserExtractedOrder;
    vendorId: string;
    pages: readonly {
      url?: string | null;
      finalUrl?: string | null;
      headings?: readonly string[] | null;
      text?: string | null;
    }[];
    before: ItemizationGraph;
  },
): Promise<{
  orderForCapture: BrowserExtractedOrder;
  promotesItemizedSibling: boolean;
}> {
  const resolved = input.byMail
    ? { order: input.order, promotedSiblingDomain: null }
    : await orderWithSiblingMerchant(tx, {
        order: input.order,
        vendor: { vendorId: input.vendorId },
        pages: input.pages,
      });
  const hasItemLines = input.before.expenses.some(
    (line) => line.lineBasis === "item_line",
  );
  const promotesItemizedSibling =
    !input.byMail &&
    hasItemLines &&
    input.before.purchase.vendorId === input.vendorId &&
    resolved.promotedSiblingDomain !== null;
  if (hasItemLines && !promotesItemizedSibling)
    refuse("already_done", "This purchase already has its items.");
  return { orderForCapture: resolved.order, promotesItemizedSibling };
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
    /** A mail's items, as `checkItems` found them in both readings. */
    items: AnsweredOrder["lines"];
    mails: readonly LoadedMail[];
    settle: typeof settleOrderEvidence;
  },
  /** What settlement found for a page that names no Purchase. */
  matched?: MatchedPurchase,
): Promise<ItemizePurchaseResult> {
  const checked = await checkRequest(
    tx,
    actor,
    dispatch,
    request,
    mails,
    true,
    matched?.id,
  );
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
    extraMails,
    sourceExternalKey: citedSourceExternalKey,
    sourceChecksum: citedSourceChecksum,
    mailedOn,
    isTied,
    chargedOn,
    facts,
    account,
    vendor,
  } = checked;
  const { member } = loaded;
  if (digestValue(checked.bundle) !== reading.pageDigest)
    refuse("source_unusable", "The stored page changed while it was read.");
  const priorNumber = priorOrderNumber(target.orderId, matched);
  const isNumberKnown = priorNumber !== null;
  const { order, read, ...left } = chargedOn
    ? asCharged(request.order, reading.order, facts, {
        items,
        chargedOn,
        mailedOn,
        isNumberKnown,
      })
    : asPrinted(
        request.order,
        reading.order,
        facts,
        isNumberKnown && carriesNumber(page.finalUrl, priorNumber),
      );
  await checkOtherNumber(tx, target, vendor.vendorIds, [
    order.orderId,
    read.orderId,
  ]);

  const { orderId } = order;
  const sourceExternalKey = citedSourceExternalKey ?? externalKeyOf(mail);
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
  orderSubjects.push(
    `purchase:${target.id}`,
    ...citedEmailSubjects(mail, extraMails),
  );
  const before = await loadItemizationGraph(tx, target.id, orderSubjects);
  const { orderForCapture, promotesItemizedSibling } =
    await prepareItemizationCaptureOrder(tx, {
      byMail,
      order,
      vendorId: vendor.vendorId,
      pages: checked.pages,
      before,
    });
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
        isNumberKnown,
        isTied,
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
    // An order is matched only once another record vouches for it.
    return recorded || isNumberKnown || matched !== undefined;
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
    ...settlementDoubts(candidate, {
      conservation: conservationRefusal(candidate),
      corroborated,
      paidInFull: paidInFull || chargedOn !== null,
      // One final charge of the whole total stands for a payment not given.
      mayLackPayment: true,
    }),
  ]);
  if (gates.length)
    refuse(
      "unclear_evidence",
      `The order cannot be booked from this page: ${[...new Set(gates)].join(", ")}.`,
    );

  const captured = account && toBinding(member, account);
  const binding: StoreBinding = captured ?? { ...member, ...vendor };

  const { externalKey, alternateExternalKeys } = mail
    ? { externalKey: sourceExternalKey, alternateExternalKeys: [] }
    : await captureKeys(
        { pageUrl: page.finalUrl },
        normalizeBrowserDomain(page.finalUrl) ??
          refuse("wrong_store", "The page has no store address."),
        binding.vendorId,
        order.orderId,
      );
  const opened = await openBooking(tx, actor, {
    authority: bookingAuthority(loaded.run, matched),
    store: binding,
    vendorIds: vendor.vendorIds,
    account: captured,
    grantId,
    order,
    orderLocator,
    externalKey,
    alternateExternalKeys,
    aliases: await replayAliases([page.url, page.finalUrl], [orderId]),
    target: {
      id: target.id,
      vendorId: target.vendorId,
      receipts,
      totalMinor,
    },
  });
  if ("refused" in opened)
    switch (opened.refused) {
      case "account_conflict":
        return refuse(
          "account_conflict",
          "This order belongs to another member or merchant.",
        );
      case "undone":
        return refuse(
          "held",
          "This is an order whose items a member took back. Only the member can settle it.",
        );
      default:
        throw repairUnauthorized(
          "The browser or its store account is no longer linked.",
        );
    }
  const { holds, ownHolds } = opened;
  refuseUnlessAgreeing(holds, order);

  const closedQuestions = await watchNeedsYouQuestions(tx, [target.id]);
  let [others, parties] = await Promise.all([
    digestOtherPurchases(tx, target.id),
    splitShares(tx, before),
  ]);
  const lineLinks: ReadonlyMap<number, LineLinks> = mail
    ? new Map()
    : citedLinks(order, read, page, checked.evidence);
  const capture = () =>
    recordCapture(tx, actor, member.ledgerPartyId, binding, orderForCapture, {
      externalKey,
      run: loaded.run.shortcode,
      namesAccount,
      mail,
      citedMails: mail ? [mail, ...extraMails] : [],
      mailChecksum: citedSourceChecksum ?? undefined,
      route,
      purchaseId: target.id,
      lineLinks,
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

  const booking = observation;
  const {
    result: [outcome],
    auditIds,
  } = await withAuditReceipts(() =>
    settle(tx, [booking], {
      actor,
      placeholderId,
      askedPurchaseId: target.id,
    }),
  );
  const createdExpenseIds = settledLines(
    outcome,
    target.id,
    before.expenses.length === 0,
    promotesItemizedSibling,
  );
  await moveMemberCategory(tx, actor, dispatch.runId, target, before);
  for (const copy of holds)
    if (!heldPage.includes(copy))
      settled.push(
        (await linkHeldCopy(tx, actor, copy, target.id)) ??
          refuse("held", `${heldSince(copy)} cannot be linked to this order.`),
      );
  const createdMailEventIds = await linkMultiMailCitations(
    tx,
    actor,
    target.id,
    order.orderId,
    observation.id,
    mail,
    extraMails,
  );
  await reconcileCitedMails(tx, mail, extraMails);
  const after = await loadItemizationGraph(
    tx,
    target.id,
    orderSubjects,
    partIds,
  );
  checkRecordedMoney(after, totalMinor);
  if (others !== (await digestOtherPurchases(tx, target.id, ...partIds)))
    refuse("wrong_target", "Booking this would change another purchase.");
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
    ...receiptExtraMails(extraMails, createdMailEventIds),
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
    ...bookingReceipt(
      matched,
      await closedQuestions(),
      captured,
      await readMadeProducts(tx, auditIds),
    ),
    closedReviews: await closeCitedSourceReviews(
      tx,
      target.id,
      observation,
      mail,
      extraMails,
    ),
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
