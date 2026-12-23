import type { ActorContext } from "@cubby/schemas/context";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  FillFromBillingRequest,
  FillFromBillingResult,
} from "@cubby/schemas/repair-writes";
import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { expense, product, purchase } from "~/server/db/schema";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { constraintViolation } from "~/server/errors/app-error";
import { buildCrudServices } from "~/server/http/request-context";

import { describeCharge, planName } from "../policy/billing-row";
import { ItemizationRefused } from "../policy/printed-order";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { openCharges } from "../repo/open-charges";
import { checkRecordedPayment } from "../repo/recorded-payments";
import {
  findRepairWrites,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import {
  booksWithout,
  decisionRevisions,
  lineDecisions,
} from "./link-products";
import {
  assertSameRequest,
  enterToWrite,
  lockRepairTarget,
  purchaseStore,
  readRunPage,
  refuse,
  RepairRefused,
  type EnterRepair,
  type RepairDispatch,
} from "./repair-target";

/**
 * Say what a purchase's one charge was for, by its row in the store's billing
 * history. The caller gives no value of the row. No amount, date or payment
 * changes: the charge's line gets the row's name and counts as an item.
 */
export async function fillFromBilling(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: FillFromBillingRequest,
): Promise<FillFromBillingResult> {
  try {
    return await enterToWrite(db, enter, (tx, dispatch) =>
      writeFill(tx, actor, dispatch, request),
    );
  } catch (error) {
    if (error instanceof RepairRefused)
      return { status: "refused", reason: error.reason, detail: error.detail };
    throw error;
  }
}

async function writeFill(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  { requestKey, purchaseShortcode, pageRef }: FillFromBillingRequest,
): Promise<FillFromBillingResult> {
  const scope = await lockRepairTarget(tx, actor, dispatch, purchaseShortcode, {
    capability: "fill_from_billing",
    verb: "changed",
    ofAccount: true,
  });
  const { target, loaded, generation } = scope;
  const kind = "fill_from_billing" as const;
  const requestDigest = digestValue({ purchaseShortcode, pageRef });
  const { runId } = dispatch;
  const [prior] = await findRepairWrites(tx, { runId, kind, requestKey });
  if (prior) {
    assertSameRequest(prior, requestDigest);
    return applied(prior.receipt, true, prior.undone);
  }
  if (!(await repairWritesEnabled(tx)))
    refuse("stopped", "A member has stopped changes from repair Runs.");

  const [line] = await openCharges(tx, eq(purchase.id, target.id));
  if (!line)
    return refuse(
      "not_one_charge",
      "This purchase already has its items, or is not one charge in US dollars, paid at once and without an order number.",
    );
  const { date, amountMinor } = line;
  const { page, commandId } = await readRunPage(tx, scope, pageRef);
  const { vendor } = await purchaseStore(tx, scope, page.finalUrl, refuse, {
    withoutAccount: true,
  });
  const q = repositoryQueries(tx);
  const atStore = inArray(purchase.vendorId, vendor.vendorIds);
  const alike = await q.$count(
    purchase,
    and(
      atStore,
      eq(purchase.date, date),
      notDeleted(purchase),
      sql`(SELECT sum(line."costMinor") FROM "Expense" line
        WHERE line."purchaseId" = "Purchase".id AND ${notDeleted("line")}) = ${amountMinor}`,
    ),
  );
  const row = describeCharge(page, line, alike);
  if ("doubt" in row) return refuse(row.reason, row.doubt);
  await checkRecordedPayment(
    tx,
    target,
    {
      cardEndings: row.cardEndings,
      yearInferred: false,
      tenderInferred: false,
      proof: null,
    },
    { orderedAt: date, totalMinor: amountMinor },
  ).catch((error: unknown) => {
    if (error instanceof ItemizationRefused)
      return refuse("account_conflict", error.detail);
    throw error;
  });

  // The same plan at the same price is the same Product, when there is one.
  // Months are not always filled in order, so a later one counts as well.
  const linked = line.held
    ? []
    : await q
        .selectDistinct({
          name: expense.name,
          id: product.id,
          shortcode: product.shortcode,
        })
        .from(expense)
        .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
        .innerJoin(product, eq(product.id, expense.productId))
        .where(
          and(
            atStore,
            ne(purchase.id, target.id),
            eq(expense.cost, amountMinor),
            eq(expense.lineBasis, "item_line"),
            notDeleted(expense),
            notDeleted(purchase),
            notDeleted(product),
          ),
        );
  const [same, ...others] = new Map(
    linked
      .filter(({ name }) => planName(name) === planName(row.name))
      .map((one) => [one.id, one.shortcode]),
  );
  const plan = others.length ? undefined : same;
  const productShortcode = plan
    ? parseShortcodeFor("product", plan[1])
    : undefined;

  const books = () =>
    booksWithout(tx, target.id, line.id, { name: "", lineBasis: "" });
  const before = await books();
  const decisionsBefore = await lineDecisions(tx, line.id);
  const after = { name: row.name, lineBasis: "item_line" as const };
  await executeEntity(
    { ...buildCrudServices(tx), db: tx, actorContext: actor },
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "expense",
      id: line.shortcode,
      data: {
        ...after,
        ...(productShortcode && { productId: productShortcode }),
      },
    }),
  );
  if ((await books()) !== before)
    return constraintViolation(
      "Naming this charge would change more than its line, so nothing was saved.",
    );
  return applied(
    await recordRepairWrite(tx, actor, {
      kind,
      runId,
      requestKey,
      requestDigest,
      generation,
      pageRef,
      commandId,
      model: loaded.run.coordinatorModel,
      purchaseId: target.id,
      undo: {
        reversible: true,
        kind: "link_expense_product",
        purchaseShortcode: target.shortcode,
        expenseShortcode: line.shortcode,
        productShortcode,
        before: {
          productId: null,
          productQuantity: line.productQuantity,
          name: line.name,
          lineBasis: "allocation",
        },
        after: { ...after, productId: plan?.[0] ?? null },
      },
      line: {
        expenseId: line.id,
        decisionsBefore,
        decisionsAfter: await decisionRevisions(tx, line.id),
        createdRows: [],
      },
    }),
    false,
    false,
  );
}

const applied = (
  { receiptRef, undo }: RepairWrite,
  replayed: boolean,
  undone: boolean,
): FillFromBillingResult => ({
  status: "applied",
  receiptRef,
  purchaseShortcode: parseShortcodeFor(
    "purchase",
    undo.purchaseShortcode ?? "",
  ),
  expenseShortcode: parseShortcodeFor("expense", undo.expenseShortcode ?? ""),
  name: undo.after?.name ?? "",
  productShortcode: undo.productShortcode
    ? parseShortcodeFor("product", undo.productShortcode)
    : null,
  replayed,
  undone,
});
