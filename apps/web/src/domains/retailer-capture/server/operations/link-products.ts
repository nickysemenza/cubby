import type { ActorContext } from "@cubby/schemas/context";
import { externalIdKind } from "@cubby/schemas/external-id";
import { productShortcode } from "@cubby/schemas/identifier-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
} from "@cubby/schemas/identifiers";
import type {
  LinkProductsRequest,
  LinkProductsResult,
} from "@cubby/schemas/repair-writes";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  memberClearedProductLink,
  repairLineSubject,
  repairLinkTakenBack,
} from "~/domains/expense/server/repo/product-link-hold";
import { digestValue } from "~/domains/financial-transaction/server/policy/booking-fingerprint";
import {
  compareNetQuantities,
  compareVariantQualifiers,
  extractNetQuantities,
  extractVariantQualifiers,
} from "~/domains/product/server/repo/product-identity-variant-guards";
import { decisionActor } from "~/domains/purchase-money/server/repo/itemization-undo";
import {
  loadItemizationGraph,
  partyCents,
} from "~/domains/purchase-money/server/repo/purchase-itemization";
import {
  needsProductBrandReview,
  resolveProductBrandName,
} from "~/domains/vendor/server/repo/product-brand";
import type { Database } from "~/server/db";
import { browserProductEvidence } from "~/server/db/browser-companion-schema";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { decisionCurrentState, expense, product } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityBrowserMutationCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { AppError, constraintViolation } from "~/server/errors/app-error";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { buildCrudServices } from "~/server/http/request-context";

import {
  codesDiffer,
  codeText,
  foldTitle,
  labelledCodes,
  orderItemEvidence,
  printsName,
  type OrderItemEvidence,
} from "../policy/order-item-evidence";
import type { CaptureMember } from "../repo/grants";
import { repairWritesEnabled } from "../repo/itemization-switch";
import { recordProductEvidence } from "../repo/product-evidence";
import { captureProductExpectedSql } from "../repo/product-link-policy";
import type { RepairAsk } from "../repo/repair-ask";
import {
  findRepairWrites,
  linkedLine,
  recordRepairWrite,
  type RepairWrite,
} from "../repo/repair-writes";
import { resolveStoreVendor } from "../repo/store-resolver";
import { undoLinkExpenseProductInTx } from "./browser-repair";
import {
  askAfter,
  assertMayWrite,
  assertSameRequest,
  enterToWrite,
  lockRepairTarget,
  readOrderPage,
  refuse,
  RepairDoubt,
  RepairRefused,
  type EnterRepair,
  type RepairDispatch,
  type RepairScope,
} from "./repair-target";

type Line = LinkProductsRequest["lines"][number];
type LineResult = LinkProductsResult["lines"][number];
type Cited = Awaited<ReturnType<typeof readOrderPage>>;

/**
 * Link item lines of a repair Run's purchase to the Products whose listings
 * its order page links. Each line is written or refused by itself.
 */
export function linkProducts(
  db: Database,
  actor: ActorContext,
  enter: EnterRepair,
  request: LinkProductsRequest,
): Promise<LinkProductsResult> {
  return enterToWrite(db, enter, (tx, dispatch) =>
    linkLines(tx, actor, dispatch, request),
  );
}

export async function linkLines(
  tx: Database,
  actor: ActorContext,
  dispatch: RepairDispatch,
  request: LinkProductsRequest,
): Promise<LinkProductsResult> {
  const { purchaseShortcode, lines } = request;
  const scope = await lockRepairTarget(tx, actor, dispatch, purchaseShortcode, {
    capability: "link_products",
    verb: "changed",
    ofAccount: true,
  });
  const { requestKey, ...asked } = request;
  const identity = {
    kind: "link_products" as const,
    runId: dispatch.runId,
    requestKey,
    pageRef: request.pageRef,
    requestDigest: digestValue(asked),
    generation: scope.generation,
    model: scope.loaded.run.coordinatorModel,
    purchaseId: scope.target.id,
  };
  const prior = await findRepairWrites(tx, {
    runId: dispatch.runId,
    kind: "link_products",
    requestKey,
  });
  if (prior.length) assertMayWrite(scope);
  for (const earlier of prior)
    assertSameRequest(earlier, identity.requestDigest);
  const enabled = await repairWritesEnabled(tx);
  // Read the page once, outside the lines' savepoints: a line that rolls back
  // must not release the locks another line relies on.
  let cited: Promise<Cited> | undefined;

  const attempt = async (line: Line): Promise<LineResult> => {
    const { expenseShortcode } = line;
    const earlier = prior.find(
      ({ receipt }) => receipt.undo.expenseShortcode === expenseShortcode,
    );
    if (earlier) return applied(earlier.receipt, true, earlier.undone);
    try {
      if (!enabled)
        refuse("stopped", "A member has stopped changes from repair Runs.");
      const page = await (cited ??= citedPage(tx, scope, request.pageRef));
      return await withTransactionDatabase(tx, async (inner) =>
        applied(
          await linkLine(inner, actor, scope, page, identity, line),
          false,
          false,
        ),
      );
    } catch (error) {
      const refused = error instanceof RepairRefused;
      if (!refused && !(error instanceof AppError)) throw error;
      if (refused) await askAfter(tx, error);
      return {
        status: "refused",
        expenseShortcode,
        reason: refused ? error.reason : "failed",
        detail: error.message,
      };
    }
  };
  const results: LineResult[] = [];
  for (const line of lines) results.push(await attempt(line));
  return { purchaseShortcode, lines: results };
}

const applied = (
  receipt: RepairWrite,
  replayed: boolean,
  undone: boolean,
): LineResult => ({
  status: "applied",
  ...linkedLine(receipt),
  receiptRef: receipt.receiptRef,
  created: receipt.undo.createdProductShortcode !== undefined,
  replayed,
  undone,
});

/** The purchase's own order page, as saving it would accept it. */
async function citedPage(
  tx: Database,
  scope: RepairScope,
  pageRef: string,
): Promise<Cited> {
  const { orderId } = scope.target;
  return orderId
    ? readOrderPage(tx, scope, pageRef, orderId)
    : refuse("number_missing", "This purchase has no order number yet.");
}

async function linkLine(
  tx: Database,
  actor: ActorContext,
  scope: RepairScope,
  cited: Cited,
  identity: Omit<RepairWrite, "receiptRef" | "commandId" | "undo" | "line">,
  line: Line,
): Promise<RepairWrite> {
  const {
    target,
    loaded: { member },
  } = scope;
  const { expenseShortcode } = line;
  const item = await openLine(tx, target.id, line);
  const [choice, ...more] = line.choices;
  if (!choice) return constraintViolation("Name a Product for this item.");
  const evidence = orderItemEvidence(
    cited.page,
    cited.pages,
    item.name,
    item.others.map(({ name }) => name),
  );
  const found = await weighListing(
    tx,
    member,
    cited,
    item,
    evidence,
    "existing" in choice ? choice.existing : null,
  );
  const { listing } = found;
  const reason =
    item.doubt ??
    (more.length ? "Several Products could be this item." : null) ??
    found.doubt;
  if (reason && !scope.confirmed)
    throw new RepairDoubt(scope, {
      slot: expenseShortcode,
      pageRef: identity.pageRef,
      seen: evidenceDigest(cited, item),
      title: item.name,
      reason,
      choices: await offeredChoices(tx, found.offered, line),
      item: { id: item.id, shortcode: expenseShortcode },
    });
  assertMayWrite(scope);

  const decisionsBefore = await lineDecisions(tx, item.id);
  const before = await booksWithout(tx, target.id, item.id);
  const kernel = { ...buildCrudServices(tx), db: tx, actorContext: actor };
  const created =
    "create" in choice
      ? await createProduct(
          tx,
          kernel,
          member,
          cited,
          { listing, own: evidence.own.join("\n") },
          item.name,
          choice.create.brand,
        )
      : null;
  const productShortcode = "create" in choice ? created! : choice.existing;
  // The member's choice teaches the listing, so the next purchase links.
  const taught =
    !created &&
    listing !== null &&
    (await saveListing(tx, member, cited, productShortcode, listing));
  await executeEntity(
    kernel,
    entityBrowserMutationCommandSchema.parse({
      action: "update",
      entity: "expense",
      id: expenseShortcode,
      data: { productId: productShortcode },
    }),
  );
  const [linked] = await repositoryQueries(tx)
    .select({
      productId: product.id,
      productQuantity: expense.productQuantity,
    })
    .from(expense)
    .innerJoin(product, eq(product.id, expense.productId))
    .where(
      and(eq(expense.id, item.id), eq(product.shortcode, productShortcode)),
    );
  if (!linked || (await booksWithout(tx, target.id, item.id)) !== before)
    return constraintViolation(
      "Linking this item would change more than its Product, so it was left as it was.",
    );
  return recordRepairWrite(tx, actor, {
    ...identity,
    commandId: cited.commandId,
    undo: {
      reversible: true,
      kind: "link_expense_product",
      purchaseShortcode: target.shortcode,
      expenseShortcode,
      productShortcode,
      ...(created && { createdProductShortcode: productShortcode }),
      before: {
        productId: null,
        productShortcode: null,
        productQuantity: item.productQuantity,
      },
      after: linked,
    },
    line: {
      expenseId: item.id,
      decisionsBefore,
      decisionsAfter: await decisionRevisions(tx, item.id),
      createdRows: created ? await productRows(tx, productShortcode) : [],
      ...(taught && {
        taughtListing: { ledgerPartyId: member.ledgerPartyId, url: listing },
      }),
    },
  });
}

/** What the cited page shows of an item, which a member's "leave it" was
 * about: its title, link and own row. The text below may be the delivery's or
 * the store's suggestions, which change by themselves. */
function evidenceDigest(
  { page }: Cited,
  { name, others }: Awaited<ReturnType<typeof openLine>>,
) {
  const { destinations, listing, own } = orderItemEvidence(
    page,
    [page],
    name,
    others.map((other) => other.name),
  );
  return digestValue({
    title: foldTitle(name),
    destinations,
    listing,
    codes: own.flatMap(labelledCodes),
    sizes: [...extractNetQuantities(own)].map(([kind, values]) => [
      kind,
      ...values,
    ]),
    variants: [...extractVariantQualifiers(own)],
  });
}

/** The likeliest Products first, then a new one, then none. */
async function offeredChoices(
  tx: Database,
  likely: readonly string[],
  { choices }: Line,
): Promise<RepairAsk["choices"]> {
  const codes = [
    ...new Set([
      ...likely.slice(0, 1),
      ...choices.flatMap((one) => ("existing" in one ? one.existing : [])),
      ...likely,
    ]),
  ];
  const rows = await repositoryQueries(tx)
    .select({ shortcode: product.shortcode, name: product.name })
    .from(product)
    .where(and(inArray(product.shortcode, codes), notDeleted(product)));
  const create = choices.find((one) => "create" in one) ?? { create: {} };
  return [
    ...codes
      .flatMap((code) => rows.find(({ shortcode }) => shortcode === code) ?? [])
      .slice(0, 4)
      .map(({ shortcode, name }) => ({
        choice: { existing: parseShortcodeFor("product", shortcode) },
        label: `Use ${name}`,
      })),
    { choice: create, label: "Add it as a new Product" },
    { choice: "leave", label: "Leave it without a Product" },
  ];
}

/** Create the item under its own title, with the one listing it links. */
async function createProduct(
  tx: Database,
  kernel: Parameters<typeof executeEntity>[0],
  member: CaptureMember,
  cited: Cited,
  { listing, own }: { listing: string | null; own: string },
  name: string,
  brand: string | undefined,
) {
  // An unprinted or unknown brand is left for later, never made up.
  const brandId =
    brand &&
    printsName(own, brand) &&
    !(await needsProductBrandReview(tx, brand))
      ? await resolveProductBrandName(tx, brand, { existingOnly: true })
      : null;
  const { item } = z.object({ item: z.object({ id: productShortcode }) }).parse(
    await executeEntity(
      kernel,
      entityBrowserMutationCommandSchema.parse({
        action: "create",
        entity: "product",
        data: { name, ...(brandId && { brandId }) },
      }),
    ),
  );
  if (listing) await saveListing(tx, member, cited, item.id, listing);
  return item.id;
}

/** Keep the page's listing on its Product. True when it was new there. */
const saveListing = async (
  tx: Database,
  member: CaptureMember,
  { vendor: { vendorId } }: Cited,
  shortcode: string,
  url: string,
) =>
  recordProductEvidence(tx, member, {
    vendorId,
    productId: parseEntityId(
      "product",
      await resolveOrThrow(tx, "product", shortcode),
    ),
    url,
    sku: null,
  });

/** A Product, locked, with its codes and listings, without the times that
 * linking another purchase to it touches. */
async function productRows(tx: Database, shortcode: string) {
  const { rows } = await repositoryQueries(tx).execute<{
    id: string;
    row: NonNullable<RepairWrite["line"]>["createdRows"][number]["row"];
  }>(sql`
    WITH item AS (SELECT * FROM "Product" WHERE shortcode = ${shortcode}
      FOR UPDATE)
    SELECT id, to_jsonb(item) - '{createdAt,updatedAt}'::text[] AS row
    FROM item
    UNION ALL
    SELECT id, to_jsonb(t) - '{createdAt,updatedAt}'::text[]
    FROM "EntityExternalId" t WHERE "entityId" IN (SELECT id FROM item)
    UNION ALL
    SELECT id, to_jsonb(t) - 'observedAt' FROM "BrowserProductEvidence" t
    WHERE "productId" IN (SELECT id FROM item)`);
  return rows;
}

/** The line, locked, when it still waits for a Product, and why a member has
 * to choose that one. */
async function openLine(tx: Database, purchaseId: PurchaseId, line: Line) {
  const q = repositoryQueries(tx);
  const [row] = await q
    .select({
      id: expense.id,
      name: expense.name,
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      takenBack: repairLinkTakenBack,
      cleared: memberClearedProductLink,
      expected: captureProductExpectedSql(memberClearedProductLink),
    })
    .from(expense)
    .where(
      and(
        eq(expense.shortcode, line.expenseShortcode),
        eq(expense.purchaseId, purchaseId),
        notDeleted(expense),
      ),
    )
    .for("update");
  if (!row)
    return refuse("not_on_purchase", "This item is not on the purchase.");
  if (row.productId)
    refuse("already_linked", "This item already has a Product.");
  if (row.cleared) refuse("held", "A member left this item without a Product.");
  if (!row.expected)
    refuse("not_expected", "This item does not call for a Product.");
  // Two lines of one title can be two variants, and a Product made for the
  // first would then match the second by name alone.
  const others = await q
    .select({ name: expense.name, productId: expense.productId })
    .from(expense)
    .where(
      and(
        eq(expense.purchaseId, purchaseId),
        eq(expense.lineKind, "principal"),
        ne(expense.id, row.id),
        notDeleted(expense),
      ),
    );
  const doubt = row.takenBack
    ? "A link for this item was undone or declined before."
    : others.some(
          (other) =>
            !other.productId && foldTitle(other.name) === foldTitle(row.name),
        )
      ? "Another item on this purchase has the same title."
      : null;
  return { ...row, others, doubt };
}

/**
 * The listing that proves this choice, or why none does: the one address at
 * this store that the order page links from the item's title. An existing Product must be the only
 * one with exactly that listing, and a new one the first. Codes, sizes and
 * names never prove a Product. They only stop one: when the pages name two of
 * a kind for the item, or one that is not the Product's. A listing another
 * Product has is not returned, so that no answer can file it twice.
 */
async function weighListing(
  tx: Database,
  member: CaptureMember,
  { vendor: { vendorId } }: Cited,
  item: Awaited<ReturnType<typeof openLine>>,
  evidence: OrderItemEvidence,
  existing: string | null,
) {
  const doubts: string[] = [];
  const ask = (doubt: string) => void doubts.push(doubt);
  const { destinations, own, lines, mine, shared } = evidence;
  const url = destinations > 1 ? null : evidence.listing;
  const store = url && (await resolveStoreVendor(tx, member, url));
  const listing =
    store && store.kind === "resolved" && store.vendor.vendorId === vendorId
      ? url
      : null;
  if (destinations > 1)
    ask("The page links this item to more than one listing.");
  else if (!listing)
    ask("The page links no listing at this store for this item.");

  const around = [...own, ...mine, ...shared];
  const printed = codeText([...around, listing ?? ""].join("\n"));
  // Dates, prices and postcodes print short numbers too, so one that no store
  // Cubby knows issued is a code only where the page calls it one.
  const labelled = around
    .flatMap(labelledCodes)
    .map(({ first }) => first)
    .join("");
  const folded = (name: SQL) =>
    sql`regexp_replace(lower(${name}), '[^[:alnum:]]+', '', 'g')`;
  const named = sql`${folded(sql`item.name`)} = ${folded(sql`${item.name}::text`)}`;
  // Every code this store may have issued, and this member's own sightings.
  // A stored address may be spelled otherwise, so each is read as the page's.
  const { rows } = await repositoryQueries(tx).execute<{
    shortcode: string;
    name: string;
    size: string | null;
    url: string | null;
    barcode: boolean | null;
    issued: boolean | null;
    words: string | null;
    digits: string | null;
    named: boolean;
    printed: boolean;
  }>(sql`
    WITH code AS (
      SELECT x."entityId" AS id, x."externalId" AS code, x.url,
        x.kind = ${externalIdKind.enum.gtin_14} AS barcode,
        source."vendorId" IS NOT NULL AS issued
      FROM "EntityExternalId" x
      LEFT JOIN "ExternalSource" source ON source.slug = x.source
      WHERE ${notDeleted("x")}
        AND (source."vendorId" IS NULL OR source."vendorId" = ${vendorId})
      UNION ALL
      SELECT "productId", sku, url, false, sku IS NOT NULL
      FROM "BrowserProductEvidence"
      WHERE "vendorId" = ${vendorId} AND "ledgerPartyId" = ${member.ledgerPartyId}
    ), held AS (
      SELECT *, nullif(ltrim(code, '0'), '') AS digits, nullif(btrim(
        regexp_replace(lower(code), '[^[:alnum:]]+', ' ', 'g')), '') AS words
      FROM code
    ), item AS (
      SELECT item.shortcode, item.name, item.size, held.url, held.barcode, held.issued,
        held.words, held.digits, ${named} AS named,
        coalesce(strpos(CASE WHEN held.issued OR held.words !~ '^[0-9 ]{1,5}$'
            THEN ${printed.words}::text ELSE ${labelled}::text END,
            ' ' || held.words || ' ') > 0
          OR (held.barcode AND strpos(${printed.digits}::text, held.digits) > 0),
          false) AS printed
      FROM "Product" item LEFT JOIN held ON held.id = item.id
      WHERE ${notDeleted("item")}
    )
    SELECT * FROM item WHERE named OR printed OR url IS NOT NULL
      OR shortcode = ${existing}`);

  const isHere = ({ url }: { url: string | null }) =>
    url !== null && listing !== null && verifiedPageUrl(url) === listing;
  const holders = [
    ...new Map(rows.filter(isHere).map((row) => [row.shortcode, row.name])),
  ];
  const known = rows.filter(({ shortcode }) => shortcode === existing);
  const chosen = known[0]?.name ?? "its title";
  const [holder] = holders;
  if (holders.length > 1) ask("More than one Product has this item's listing.");
  else if (holder && holder[0] !== existing)
    ask(`${holder[1]} already has this item's listing.`);
  const isCode = (
    { barcode, issued, digits, words }: (typeof rows)[number],
    { kind, code, first }: ReturnType<typeof labelledCodes>[number],
  ) =>
    barcode
      ? kind === "barcode" && first === ` ${digits} `
      : issued === true &&
        kind !== "barcode" &&
        code.startsWith(` ${words} `) &&
        first.length <= ` ${words} `.length;
  // A code never links by itself, but its Product is the best one to offer.
  const address = URL.parse(listing ?? "")?.pathname.split("/") ?? [];
  const parts = address.map((part) => codeText(part).words);
  const codedBy = (texts: readonly string[], inAddress = false) => {
    const found = texts.flatMap(labelledCodes);
    const held = rows.filter(
      (row) =>
        found.some((one) => isCode(row, one)) ||
        (inAddress && row.issued && parts.includes(` ${row.words} `)),
    );
    return [...new Map(held.map((row) => [row.shortcode, row.name]))];
  };
  const coded = codedBy(own, true);
  const below = codedBy(lines);
  const alike =
    coded.length === 1 ? coded[0] : below.find(([code]) => code === existing);
  if (listing && !holder && alike)
    ask(
      `${alike[1]} looks like the same item, but its store page isn't saved yet.`,
    );
  else if (existing && listing && !holder)
    ask(`${chosen} does not have the listing this page links.`);
  if (!existing && rows.some((row) => row.named))
    ask("There is already a Product with this name.");
  if (rows.some((row) => row.shortcode !== existing && row.printed))
    ask("The page prints another Product's code near this item.");
  if (shared.some((text) => labelledCodes(text).length))
    ask("The page prints a code that could be this item's or another's.");

  // Below the last item runs the rest of the page, so what follows is about
  // the page and not surely about the item.
  const [about] = doubts.splice(0);
  const codes = [...own, ...mine].flatMap(labelledCodes);
  for (const isBarcode of [true, false]) {
    const found = codes.filter(
      ({ kind }) => (kind === "barcode") === isBarcode,
    );
    const its = known.filter(
      ({ barcode, issued }) => barcode === isBarcode && (isBarcode || issued),
    );
    // A Product can have several listings, each with its own code.
    const here = its.filter(isHere);
    const isIts = (one: (typeof found)[number]) =>
      (here.length ? here : its).some((row) => isCode(row, one));
    // A model number that matches does not excuse another SKU.
    const skus = found.filter(({ kind }) => kind === "sku");
    if (its.length && found.length && !(skus.length ? skus : found).some(isIts))
      ask(`Near this item, the page prints another code than ${chosen} has.`);
  }
  if (codes.some((one) => codes.some((other) => codesDiffer(one, other))))
    ask("The page shows two codes near this item.");
  // A line below the title may need it to say what it is about.
  const printedLines = [
    ...lines,
    ...lines.map((line) => `${item.name} ${line}`),
  ];
  const two = differ(printedLines);
  const other = differ([
    ...printedLines,
    known[0]?.name ?? item.name,
    known[0]?.size ?? "",
  ]);
  if (two) ask(`The page shows two ${two}s near this item.`);
  else if (lines.some((line) => offersSeveral(line, item.name)))
    ask("The page offers several sizes or versions near this item.");
  else if (other)
    ask(`Near this item, the page shows another ${other} than ${chosen} has.`);
  const isFree = holders.every(([code]) => code === existing);
  return {
    listing: isFree ? listing : null,
    doubt: [about, doubts[0]].filter(Boolean).join(" ") || null,
    offered: [
      ...[...holders, ...coded, ...below].map(([code]) => code),
      ...rows
        .filter((row) => row.named || row.printed)
        .map(({ shortcode }) => shortcode),
    ],
  };
}

/** Whether a line gives several sizes, or variants, that the title does not.
 * One that agrees with the Product would hide the other. */
function offersSeveral(line: string, title: string) {
  const stated = extractNetQuantities([title]);
  const variants = extractVariantQualifiers([title]);
  return (
    [...extractNetQuantities([line])].some(
      ([kind, sizes]) =>
        sizes.length > 1 &&
        sizes.some((size) => !stated.get(kind)?.includes(size)),
    ) ||
    [...extractVariantQualifiers([line])].filter((word) => !variants.has(word))
      .length > 1
  );
}

/** What two of these statements about one item differ in, if anything. */
function differ(statements: readonly string[]) {
  const values = [...new Set(statements)].map((text) => ({
    size: extractNetQuantities([text]),
    variant: extractVariantQualifiers([text]),
  }));
  const some = (differs: (one: Value, other: Value) => boolean) =>
    values.some((one) => values.some((other) => differs(one, other)));
  type Value = (typeof values)[number];
  if (some((a, b) => compareNetQuantities(a.size, b.size) === "different"))
    return "size";
  return some(
    (a, b) => compareVariantQualifiers(a.variant, b.variant) === "different",
  )
    ? "version"
    : null;
}

/** Digest the purchase and each person's cents, except the line's own link. */
async function booksWithout(
  tx: Database,
  purchaseId: PurchaseId,
  expenseId: string,
) {
  const graph = await loadItemizationGraph(tx, purchaseId, []);
  return digestValue({
    parties: await partyCents(tx, graph),
    graph: {
      ...graph,
      expenses: graph.expenses.map((row) =>
        row.id === expenseId
          ? { ...row, productId: null, productQuantity: null }
          : row,
      ),
      decisions: graph.decisions.filter(
        ({ subject }) => subject !== `expense:${expenseId}`,
      ),
    },
  });
}

/** The line's Product and quantity decisions, which a link and its undo
 * both rewrite. */
async function lineDecisions(tx: Database, expenseId: string) {
  const subject = `expense:${expenseId}`;
  const slots = ["productId", "productQuantity"];
  const rows = await repositoryQueries(tx)
    .select({
      subject: decisionCurrentState.subject,
      slot: decisionCurrentState.slot,
      decisionId: decisionCurrentState.decisionId,
      kind: decisionCurrentState.kind,
      value: decisionCurrentState.value,
      actorKind: decisionCurrentState.actorKind,
      actorId: decisionCurrentState.actorId,
    })
    .from(decisionCurrentState)
    .where(
      and(
        eq(decisionCurrentState.subject, subject),
        eq(decisionCurrentState.channel, "assignment"),
        inArray(decisionCurrentState.slot, slots),
      ),
    );
  return slots.map(
    (slot) =>
      rows.find((row) => row.slot === slot) ?? {
        subject,
        slot,
        decisionId: null,
        kind: null,
        value: null,
      },
  );
}

const decisionRevisions = async (tx: Database, expenseId: string) =>
  (await lineDecisions(tx, expenseId)).map(({ decisionId }) => decisionId);

/**
 * Take one link back. The line's decisions return to what they were, so an
 * itemization below it can be undone next, and a hold of its own keeps every
 * automatic link off the line. A member's decision made since, even for the
 * same Product, stands.
 */
export async function undoProductLink(
  tx: Database,
  actor: ActorContext,
  { undo, purchaseId, receiptRef }: RepairWrite,
  line: NonNullable<RepairWrite["line"]>,
) {
  const q = repositoryQueries(tx);
  const here = and(
    eq(expense.id, parseEntityId("expense", line.expenseId)),
    eq(expense.purchaseId, parseEntityId("purchase", purchaseId)),
    notDeleted(expense),
  );
  if (!(await q.$count(expense, here)))
    constraintViolation("This item is no longer on the purchase.");
  if (
    digestValue(await decisionRevisions(tx, line.expenseId)) !==
    digestValue(line.decisionsAfter)
  )
    constraintViolation(
      "This item's Product or quantity was decided again since. Undo is refused.",
    );
  const rows = undo.createdProductShortcode
    ? await productRows(tx, undo.createdProductShortcode)
    : [];
  const kept = new Set(rows.map(digestValue));
  const changed = line.createdRows.filter((row) => !kept.has(digestValue(row)));
  if (changed.some(({ id }) => id !== undo.after?.productId))
    constraintViolation(
      "The new Product's codes or listing were changed since. Undo is refused.",
    );
  await undoLinkExpenseProductInTx(
    tx,
    { ...buildCrudServices(tx), db: tx, actorContext: actor },
    // An edited Product is no longer this link's to remove.
    changed.length ? { ...undo, createdProductShortcode: undefined } : undo,
    line.createdRows.map(({ id }) => id),
  );
  const { taughtListing: taught } = line;
  if (taught && undo.after?.productId)
    await q
      .delete(browserProductEvidence)
      .where(
        and(
          eq(
            browserProductEvidence.productId,
            parseEntityId("product", undo.after.productId),
          ),
          eq(browserProductEvidence.url, taught.url),
          eq(
            browserProductEvidence.ledgerPartyId,
            parseEntityId("ledgerParty", taught.ledgerPartyId),
          ),
        ),
      );
  const hold = {
    subject: `${repairLineSubject}:${line.expenseId}`,
    slot: "productId",
    kind: "none" as const,
    value: { receiptRef },
  };
  // One that was never made is released. Each has to be the current decision
  // of its slot, also right after the one this undo just replaced.
  await q.insert(decision).values(
    [...line.decisionsBefore, hold].map((state) => ({
      ...decisionActor(actor),
      ...state,
      channel: "assignment" as const,
      field: state.slot,
      kind: state.kind ?? ("release" as const),
      at: sql`greatest(now()::timestamp, (
        SELECT ${decisionCurrentState.at} + interval '1 microsecond'
        FROM ${decisionCurrentState}
        WHERE ${decisionCurrentState.subject} = ${state.subject}
          AND ${decisionCurrentState.channel} = ${"assignment"}
          AND ${decisionCurrentState.slot} = ${state.slot}))`,
    })),
  );
}
