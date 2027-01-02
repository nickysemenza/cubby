import { createHash } from "node:crypto";

import {
  type FinanceCategoryApplyInput,
  financeCategoryReviewSchema,
} from "@cubby/schemas/ai";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  financeReviewFields,
  isFinanceReviewEntity,
} from "@cubby/schemas/field-suggestion-policy";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import { mutationSideEffectsWithWarnings } from "@cubby/schemas/mutation-side-effects";
import { sourceOccurrenceReviewState } from "@cubby/schemas/source-occurrence-fields";
import {
  sourceTransactionRecordDisposition,
  sourceTransactionRecordProviderStatus,
} from "@cubby/schemas/source-transaction-record-fields";
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import {
  type ExpenseSpendingCategoryResolutionDraft,
  expenseSpendingCategoryResolutionSql,
  expenseCategoryRepeatsSql,
  vendorItemEvidenceSql,
  parseExpenseCategoryResolution,
  spendingClassificationDigest,
} from "~/domains/expense/server/repo/expense-category-resolution";
import {
  type ExpenseSpendingAllocationRow,
  loadExpenseSpendingAllocations,
} from "~/domains/expense/server/repo/expense-spending-allocation";
import { withReviewedSpendingClassification } from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import {
  type SpendingCategoryCandidate,
  spendingSuggestionOptions,
} from "~/domains/spending-category/server/repo/suggestion-options";
import {
  sourceObservationFacts,
  statementRejected,
} from "~/domains/transaction-import/server/repo/source-observation-state";
import { updateVendor } from "~/domains/vendor/server/repo/vendor";
import { loadVendorSuggestionContext } from "~/domains/vendor/server/repo/vendor-suggestion-context";
import type { Database } from "~/server/db";
import type { ChainRungKey } from "~/server/db/computed/declared-chain";
import { minorToDollarsSql } from "~/server/db/computed/money";
import { sourceOccurrenceHasUnresolvedHistory } from "~/server/db/computed/source-occurrence-history-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { withMoneyLock } from "~/server/db/money-lock";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { preloadEntityRuntime } from "~/server/entity-kernel/plugins";
import { createAppError } from "~/server/errors/app-error";
import { generatedEntityUpdateCommandSchema } from "~/server/generated/entity-bindings.gen";
import { recordChange } from "~/server/generic/changes/repo/change";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const evidenceRow = z.record(z.string(), z.json());
const rowsSchema = z.array(evidenceRow);
const financeTables = {
  purchase: "Purchase",
  expense: "Expense",
} as const;
type FinanceEntity = keyof typeof financeTables;
const rootFields = {
  purchase: [
    "shortcode",
    "name",
    "displayLabel",
    "orderId",
    "date",
    "notes",
    "vendorId",
    "spendingCategoryId",
  ],
  expense: [
    "shortcode",
    "name",
    "cost",
    "productQuantity",
    "date",
    "notes",
    "lineKind",
    "lineBasis",
    "economicRole",
    "costType",
    "trade",
    "purchaseId",
    "productId",
    "spendingCategoryId",
  ],
} as const;

function savedFinanceBasis(
  entity: FinanceEntity,
  root: z.infer<typeof evidenceRow>,
  purchases: z.infer<typeof rowsSchema>,
  lines: z.infer<typeof rowsSchema>,
) {
  const basis = Object.fromEntries(
    Object.entries(root)
      .filter(([key]) => key !== "spendingCategoryId")
      .map(([key, value]) => [key, value === null ? null : String(value)]),
  );
  if (entity === "purchase")
    basis.vendorId = z
      .string()
      .nullable()
      .parse(purchases[0]?.vendorId ?? null);
  if (entity === "expense") {
    basis.purchaseId = z
      .string()
      .nullable()
      .parse(purchases[0]?.shortcode ?? null);
    basis.productId = z
      .string()
      .nullable()
      .parse(lines[0]?.product ?? null);
  }
  return basis;
}

/** Identifiers in the saved evidence: the fingerprint fences on them, but
 * the prompt names records by name, path and amounts. Purchase codes stay
 * so lines and allocations remain grouped by their Purchase. */
const evidenceIds = {
  root: [
    "shortcode",
    "purchaseId",
    "vendorId",
    "productId",
    "spendingCategoryId",
  ],
  purchase: ["vendorId", "storedSpendingCategoryId", "spendingCategoryId"],
  line: [
    "shortcode",
    "product",
    "productCategoryId",
    "storedSpendingCategoryId",
    "spendingCategoryId",
    "classification",
  ],
  allocation: ["transaction"],
  categoryAllocation: ["spendingCategoryId", "spendingCategoryShortcode"],
} as const;

/** A row without its identifiers and empty fields, which tell the model nothing. */
function promptRow(
  row: z.infer<typeof evidenceRow>,
  omit: readonly string[],
): z.infer<typeof evidenceRow> {
  return Object.fromEntries(
    Object.entries(row).filter(
      ([key, value]) =>
        !omit.includes(key) &&
        value !== null &&
        value !== undefined &&
        !(Array.isArray(value) && value.length === 0),
    ),
  );
}

// A bank import can retain useful wording that was never copied to the payment.
// Keep it attributed as provider evidence, never as an assigned spending category.
const statementFacts = sql`(
  SELECT jsonb_agg(DISTINCT fact ORDER BY fact)
  FROM "SourceTransactionRecord" o
  -- Keep the lookup parameterized. Flattening this join scans the entire
  -- observation history and resolves every assignment for each payment.
  JOIN LATERAL (
    SELECT * FROM ${sourceObservationFacts} head
    WHERE head.id=o."currentObservationId" OFFSET 0
  ) obs ON obs."eventId"=o.id
  CROSS JOIN LATERAL (SELECT jsonb_strip_nulls(jsonb_build_object(
    'notes',CASE WHEN lower(trim(obs."providerNotes")) IS DISTINCT FROM lower(trim(t.notes)) THEN nullif(trim(obs."providerNotes"),'') END,
    'description',CASE WHEN lower(trim(obs."rawDescription")) IS DISTINCT FROM lower(trim(t."rawDescription")) THEN nullif(trim(obs."rawDescription"),'') END,
    'providerCategory',CASE WHEN lower(trim(obs."sourceCategory")) IS DISTINCT FROM lower(trim(t."sourceCategory")) THEN nullif(trim(obs."sourceCategory"),'') END
  )) AS fact) extra
  WHERE o."acceptedTransactionId"=t.id AND o.id=o."eventId" AND ${notDeleted("o")}
    AND obs.current AND ${notDeleted("obs")}
    AND obs."accountId"=t."accountId" AND obs."retiredAt" IS NULL AND obs."withdrawnAt" IS NULL
    AND obs."supersededByEventId" IS NULL AND obs."supersededByRowId" IS NULL
    AND obs."storedReviewState"=${sourceOccurrenceReviewState.enum.ready}
    AND obs.disposition=${sourceTransactionRecordDisposition.enum.open}
    AND obs."providerStatus"=${sourceTransactionRecordProviderStatus.enum.posted}
    AND (${statementRejected}) IS NOT TRUE
    AND NOT ${sourceOccurrenceHasUnresolvedHistory(sql`o.id`, sql`t.id`)}
    AND fact <> '{}'::jsonb
)`;

/** Each owner's own bounded evidence, in order. `evidence` reads `owner.id`. */
async function evidenceByOwner(
  db: Database,
  ownerIds: readonly string[],
  evidence: SQL,
  order: SQL,
): Promise<Map<string, z.infer<typeof rowsSchema>>> {
  const byOwner = new Map<string, z.infer<typeof rowsSchema>>();
  if (!ownerIds.length) return byOwner;
  const rows = rowsSchema.parse(
    await unwrapDb(db).execute(
      sql`SELECT evidence.*, owner.id AS "evidenceOwner"
        FROM unnest(${uuidArrayParam(ownerIds)}) AS owner(id)
        CROSS JOIN LATERAL (${evidence}) evidence ORDER BY ${order}`,
      "objects",
    ),
  );
  for (const { evidenceOwner, ...row } of rows) {
    const owner = z.string().parse(evidenceOwner);
    const owned = byOwner.get(owner);
    if (owned) owned.push(row);
    else byOwner.set(owner, [row]);
  }
  return byOwner;
}

/** Saved evidence only: no client edits or unrelated household records enter a reviewed proposal. */
export async function loadFinanceSuggestionContext(
  db: Database,
  entity: FinanceEntity,
  entityId: string,
) {
  const id = await resolveOrThrow(
    db,
    entity,
    parseShortcodeFor(entity, entityId),
  );
  const context = (await loadFinanceSuggestionContexts(db, entity, [id])).get(
    id,
  );
  if (!context)
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Finance category suggestions require a live saved record.",
    );
  return context;
}

/** Every live record's evidence by id, exactly as it reads on its own. */
export async function loadFinanceSuggestionContexts(
  db: Database,
  entity: FinanceEntity,
  ids: readonly string[],
): Promise<Map<string, FinanceSuggestionContext>> {
  if (!ids.length) return new Map();
  const database = unwrapDb(db);
  // The inspector and the prediction use the same self-excluding matches.
  // Only category paths enter the prompt, never another receipt's identifiers.
  const repeatCodes =
    entity === "expense"
      ? sql`(SELECT to_jsonb(r."categoryCodes") FROM (${expenseCategoryRepeatsSql(undefined, sql`saved.id`)}) r)`
      : sql`NULL`;
  // Other items give receipt context, never their assigned or inherited answers.
  // Keep the target separate even when another line sorts ahead of it.
  const otherItems =
    entity === "expense"
      ? sql`(
    SELECT jsonb_agg(to_jsonb(item) ORDER BY item.shortcode)
    FROM (
      SELECT e.shortcode, e.name, ${minorToDollarsSql(sql`e."costMinor"`, "float8")} AS cost,
        e."productQuantity"
      FROM "Expense" e
      WHERE e."purchaseId" = saved."purchaseId" AND e.id <> saved.id
        AND ${vendorItemEvidenceSql("e")}
      ORDER BY e.shortcode LIMIT 200
    ) item
  )`
      : sql`NULL`;
  const rootRows = z
    .array(
      z.object({
        id: z.string(),
        data: evidenceRow,
        otherItems: rowsSchema.nullable(),
        repeatCodes: z.array(z.string()).nullable(),
      }),
    )
    .parse(
      await database.execute(
        sql`
    SELECT saved.id, to_jsonb(saved) AS data, ${otherItems} AS "otherItems", ${repeatCodes} AS "repeatCodes" FROM ${sql.identifier(financeTables[entity])} saved WHERE saved.id = ANY(${uuidArrayParam(ids)}) AND ${notDeleted("saved")}
  `,
        "objects",
      ),
    );
  if (!rootRows.length) return new Map();
  const purchaseIdOf = ({ id, data }: (typeof rootRows)[number]) =>
    entity === "purchase"
      ? id
      : z
          .string()
          .nullable()
          .parse(data.purchaseId ?? null);
  const purchaseIds = [
    ...new Set(rootRows.flatMap((root) => purchaseIdOf(root) ?? [])),
  ];
  const purchasesById = await evidenceByOwner(
    db,
    purchaseIds,
    sql`
    SELECT p.shortcode, p."displayLabel", p."orderId", p.date, p.notes,
      v.shortcode AS "vendorId", v.name AS vendor, v.notes AS "vendorNotes",
      p."spendingCategoryId" AS "storedSpendingCategoryId", p."spendingCategoryOrigin", c.shortcode AS "spendingCategoryId", c.name AS "spendingCategory"
    FROM "Purchase" p LEFT JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
    LEFT JOIN "SpendingCategory" c ON c.id = p."spendingCategoryId" AND ${notDeleted("c")}
    WHERE p.id = owner.id AND ${notDeleted("p")}
  `,
    sql`evidence.shortcode`,
  );
  // Resolve dependent facts as they would appear after Reset. Keep the raw
  // stored fields in evidence so an edit still invalidates a pending review.
  // Saved suggestions are left out: they would come back as facts.
  const draft: ExpenseSpendingCategoryResolutionDraft = {
    withoutSuggestions: true,
    ...(entity === "purchase" && {
      purchases: rootRows.map(({ id }) => ({
        id: parseEntityId("purchase", id),
        spendingCategoryId: null,
      })),
    }),
    ...(entity === "expense" && {
      expenses: rootRows.map(({ id }) => ({
        id: parseEntityId("expense", id),
        spendingCategoryId: null,
      })),
    }),
  };
  const linesByOwner = await evidenceByOwner(
    db,
    rootRows.map(({ id }) => id),
    sql`
    SELECT e.shortcode, e.name, ${minorToDollarsSql(sql`e."costMinor"`, "float8")} AS cost, e."productQuantity", e.date, e.notes, e."lineKind", e."lineBasis", e."economicRole", e."costType", e.trade,
      p.shortcode AS purchase, g.shortcode AS product, g.name AS "productName", (SELECT b.name FROM "Vendor" b WHERE b.id=g."brandId" AND ${notDeleted("b")}) AS "brandName", g.model, g.notes AS "productNotes",
      pc.shortcode AS "productCategoryId", pc.name AS "productCategory",
      e."spendingCategoryId" AS "storedSpendingCategoryId", c.shortcode AS "spendingCategoryId", c.name AS "spendingCategory",
      ${expenseSpendingCategoryResolutionSql("e", draft)} AS "classification"
    FROM "Expense" e LEFT JOIN "Purchase" p ON p.id = e."purchaseId" AND ${notDeleted("p")}
    LEFT JOIN "Product" g ON g.id = e."productId" AND ${notDeleted("g")}
    LEFT JOIN "ProductCategory" pc ON pc.id = g."categoryId" AND ${notDeleted("pc")}
    LEFT JOIN "SpendingCategory" c ON c.id = e."spendingCategoryId" AND ${notDeleted("c")}
    WHERE ${notDeleted("e")} AND ${entity === "expense" ? sql`e.id = owner.id` : sql`e."purchaseId" = owner.id`}
    ORDER BY e.shortcode LIMIT 201
  `,
    sql`evidence.shortcode`,
  );
  // A split charge contributes only this order's signed share. Keep bank
  // facts independent of any category inferred from the order itself.
  const allocationsByPurchase = await evidenceByOwner(
    db,
    purchaseIds,
    sql`
    SELECT p.shortcode AS purchase, t.shortcode AS transaction,
      ${minorToDollarsSql(sql`a."amountMinor"`, "float8")} AS amount,
      t.merchant, t."rawDescription", t."sourceCategory", t.kind, t.status, t.notes,
      ${statementFacts} AS "statementFacts",
      coalesce(t."postedDate", t."transactionDate") AS date
    FROM "FinancialTransactionAllocation" a
    JOIN "Purchase" p ON p.id = a."purchaseId" AND ${notDeleted("p")}
    JOIN "FinancialTransaction" t ON t.id = a."transactionId" AND ${notDeleted("t")}
    WHERE ${notDeleted("a")} AND t.status <> ${"void"}
      AND p.id = owner.id
    ORDER BY p.shortcode, t.shortcode LIMIT 101
  `,
    sql`evidence.purchase, evidence.transaction`,
  );
  const categories = await spendingSuggestionOptions(db);
  const classificationRevision = await spendingClassificationDigest(db);
  const categoryAllocations = new Map<string, ExpenseSpendingAllocationRow[]>();
  if (entity === "expense") {
    // An item line reads only its own category, so every one can be drafted at
    // once. A tax or fee line reads its siblings' categories: drafting those
    // away because they share this batch would change its evidence. Its own
    // category is never read, so it needs no draft.
    const isItem = ({ data }: (typeof rootRows)[number]) =>
      data.lineKind === expenseLineKindSchema.enum.principal;
    for (const [rows, rowDraft] of [
      [rootRows.filter(isItem), draft],
      [
        rootRows.filter((root) => !isItem(root)),
        { withoutSuggestions: true as const },
      ],
    ] as const) {
      if (!rows.length) continue;
      const allocated = await loadExpenseSpendingAllocations(
        db,
        rows.map(({ id }) => parseEntityId("expense", id)),
        rowDraft,
      );
      for (const [id, shares] of allocated) categoryAllocations.set(id, shares);
    }
  }
  return new Map(
    rootRows.map((root) => {
      const purchaseId = purchaseIdOf(root) ?? "";
      return [
        root.id,
        financeSuggestionContext(entity, {
          row: root.data,
          siblings: root.otherItems ?? [],
          matches: root.repeatCodes,
          purchases: purchasesById.get(purchaseId) ?? [],
          lines: linesByOwner.get(root.id) ?? [],
          payments: allocationsByPurchase.get(purchaseId) ?? [],
          categoryAllocations: categoryAllocations.get(root.id) ?? [],
          categories,
          classificationRevision,
        }),
      ];
    }),
  );
}

type ExpenseCategoryRung = ChainRungKey<"expense", "spendingCategoryId">;

/** How the prompt names what decided a line's category. */
const classificationSources = {
  override: "expense override",
  context: "vendor food context",
  mapping: "product category mapping",
  purchase: "purchase default",
  merchant: "vendor default",
  blocked: "product category blocked",
  suggestion: "Suggested",
} satisfies Record<ExpenseCategoryRung, string>;

const decidedClassification = z.object({
  value: z.string().nullable(),
  rung: z
    .enum(
      // SAFETY: `satisfies` above makes these exactly the declared rungs.
      Object.keys(classificationSources) as [ExpenseCategoryRung],
    )
    .nullable(),
});

const classificationSource = (
  rung: ExpenseCategoryRung | null,
  legacyDefault: boolean,
) =>
  rung === null
    ? "none"
    : rung === "purchase" && legacyDefault
      ? "legacy purchase default; provenance needs review"
      : classificationSources[rung];

type FinanceSuggestionContext = ReturnType<typeof financeSuggestionContext>;

function financeSuggestionContext(
  entity: FinanceEntity,
  {
    row,
    siblings,
    matches,
    purchases,
    lines,
    payments,
    categoryAllocations,
    categories,
    classificationRevision,
  }: {
    row: z.infer<typeof evidenceRow>;
    siblings: z.infer<typeof rowsSchema>;
    matches: string[] | null;
    purchases: z.infer<typeof rowsSchema>;
    lines: z.infer<typeof rowsSchema>;
    payments: z.infer<typeof rowsSchema>;
    categoryAllocations: ExpenseSpendingAllocationRow[];
    categories: SpendingCategoryCandidate[];
    classificationRevision: string;
  },
) {
  const shortcode = parseShortcodeFor(entity, String(row.shortcode));
  const root = Object.fromEntries(
    rootFields[entity].map((key) => [
      key,
      (entity === "expense" && key === "cost" ? lines[0]?.cost : row[key]) ??
        null,
    ]),
  );
  const allocations: z.infer<typeof rowsSchema> = payments.map(
    ({ notes, statementFacts, ...payment }) => {
      // Omit empty additions so unrelated payments retain their existing fingerprint.
      const memo = typeof notes === "string" ? notes.trim() : "";
      return {
        ...payment,
        ...(memo && { notes: memo }),
        ...(statementFacts && { statementFacts }),
      };
    },
  );
  const truncated =
    lines.length + siblings.length > 200 || allocations.length > 100;
  const evidence = {
    ...(matches?.length ? { matchingOverrides: matches } : {}),
    ...(siblings.length ? { otherItems: siblings } : {}),
    savedRecord: root,
    categoryAllocations,
    purchases,
    allocations: allocations.slice(0, 100),
    lines: lines.slice(0, 200),
    truncated,
  };
  const categoryPath = new Map<string, string>(
    categories.map((row) => [row.id, row.path]),
  );
  // The revision fences apply on household classification policy; the
  // prompt shows its effect on these lines, never the hash itself.
  const subject = JSON.stringify({
    ...(matches?.length
      ? {
          matchingExpenseExamples: matches.map((code) =>
            categoryPath.get(code),
          ),
          conflictingExamples: matches.length > 1,
        }
      : {}),
    ...(siblings.length
      ? {
          otherItems: siblings.map((item) => promptRow(item, evidenceIds.line)),
        }
      : {}),
    savedRecord: promptRow(root, evidenceIds.root),
    categoryAllocations: rowsSchema
      .parse(categoryAllocations)
      .map((allocation) =>
        promptRow(allocation, evidenceIds.categoryAllocation),
      ),
    purchases: evidence.purchases.map((row) =>
      promptRow(
        row,
        entity === "purchase"
          ? [
              ...evidenceIds.purchase,
              "spendingCategory",
              "spendingCategoryOrigin",
            ]
          : evidenceIds.purchase,
      ),
    ),
    allocations: evidence.allocations.map((row) =>
      promptRow(row, evidenceIds.allocation),
    ),
    lines: evidence.lines.map((line) => {
      const resolution = parseExpenseCategoryResolution(line.classification);
      const { rung } = decidedClassification.parse(line.classification);
      const legacyDefault = purchases.some(
        (purchase) =>
          purchase.shortcode === line.purchase &&
          purchase.spendingCategoryOrigin === "legacy",
      );
      const value =
        typeof resolution.value === "string"
          ? (categoryPath.get(resolution.value) ?? null)
          : null;
      return {
        ...promptRow(
          line,
          entity === "expense"
            ? [...evidenceIds.line, "spendingCategory"]
            : evidenceIds.line,
        ),
        classification: promptRow(
          {
            category: value,
            source: classificationSource(rung, legacyDefault),
            via: resolution.sourceEntity?.name ?? null,
          },
          [],
        ),
      };
    }),
    truncated,
  });
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        entity,
        entityId: shortcode,
        evidence,
        classificationRevision,
        categories,
      }),
    )
    .digest("hex");
  const basis = savedFinanceBasis(entity, root, purchases, lines);
  // Purchase fallback precedence in `expenseSpendingCategoryResolutionSql`:
  // only these sources outrank it on a principal line.
  const outranksFallback: readonly (ExpenseCategoryRung | null)[] = [
    "override",
    "context",
    "mapping",
  ];
  const lineCategories = lines.map((line) => {
    const { value, rung } = decidedClassification.parse(line.classification);
    return {
      value,
      takesFallback:
        line.lineKind === "principal" && !outranksFallback.includes(rung),
    };
  });
  /** A Purchase fallback equal to a category its Expense lines already
   * resolve to, where every line that would take the fallback already has it,
   * changes nothing; it is withheld as a policy decline. */
  const declinesSuggestion = (target: string, value: string) =>
    entity === "purchase" &&
    target === "spendingCategoryId" &&
    lineCategories.some((line) => line.value === value) &&
    lineCategories.every((line) => !line.takesFallback || line.value === value);
  return {
    publicId: shortcode,
    subject,
    categories,
    fingerprint,
    declinesSuggestion,
    hasImportedCategory:
      entity === "purchase" && row.spendingCategoryOrigin === "source",
    hasSignal:
      lines.length > 0 ||
      allocations.some(
        (payment) =>
          payment.merchant || payment.rawDescription || payment.notes,
      ) ||
      purchases.some((p) => p.vendor || p.displayLabel || p.notes),
    basis,
    truncated,
  };
}

/** Freshness and the audited entity write share the same committed operation. */
export async function applyFinanceCategorySuggestion(
  context: EntityKernelContext,
  input: FinanceCategoryApplyInput,
) {
  const review = financeCategoryReviewSchema.parse(input);
  const suppliedFields = financeCategoryReviewSchema.shape.field
    .unwrap()
    .options.filter((key) => input[key] !== undefined);
  if (isFinanceReviewEntity(review.entity, "vendor")) {
    return withMoneyLock(context.db, async (db) => {
      const current = await loadVendorSuggestionContext(db, review.entityId);
      if (current.truncated || current.fingerprint !== review.fingerprint)
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Vendor purchase evidence or saved defaults changed; request a fresh suggestion before applying.",
        );
      const vendorFields: readonly string[] = financeReviewFields("vendor");
      const patch = {
        ...(input.spendingProfile === undefined
          ? {}
          : { spendingProfile: input.spendingProfile }),
        ...(input.defaultSpendingCategoryId === undefined
          ? {}
          : { defaultSpendingCategoryId: input.defaultSpendingCategoryId }),
      };
      if (
        Object.keys(patch).length === 0 ||
        suppliedFields.some((key) => !vendorFields.includes(key))
      )
        throw createAppError(
          "CONSTRAINT_VIOLATION",
          "Review a vendor default category or spending profile.",
        );
      await withReviewedSpendingClassification(db, () =>
        updateVendor(
          db,
          parseShortcodeFor("vendor", review.entityId),
          patch,
          context.actorContext,
        ),
      );
      await recordChange(db, { kind: "source", categories: ["vendor"] });
      return {
        ...input,
        sideEffects: mutationSideEffectsWithWarnings(undefined),
      };
    });
  }
  const financeFields: readonly string[] = financeReviewFields("finance");
  if (
    !input.spendingCategoryId ||
    suppliedFields.some((key) => !financeFields.includes(key))
  )
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Review an Expense category or Purchase fallback.",
    );
  // FinancialTransaction declares no reviewed field: it carries source evidence only.
  if (!isFinanceReviewEntity(review.entity, "finance"))
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "Classify Expense lines or review the Purchase fallback; transactions carry source evidence only.",
    );
  const financeEntity = review.entity;
  const spendingCategoryId = input.spendingCategoryId;
  await preloadEntityRuntime(financeEntity);
  return withMoneyLock(context.db, async (db) => {
    const current = await loadFinanceSuggestionContext(
      db,
      financeEntity,
      review.entityId,
    );
    if (current.truncated)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Linked evidence exceeds the review limit; review the record and choose a category manually.",
      );
    if (current.fingerprint !== review.fingerprint)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "The saved finance record or linked evidence changed; review again before applying the category.",
      );
    if (current.hasImportedCategory)
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This purchase has an imported category. Edit the expense instead.",
      );
    await resolveOrThrow(db, "spendingCategory", spendingCategoryId);
    const result = await executeEntityAs(
      { ...context, db },
      "update",
      generatedEntityUpdateCommandSchema.parse({
        action: "update",
        entity: financeEntity,
        id: parseShortcodeFor(financeEntity, review.entityId),
        data: { spendingCategoryId: spendingCategoryId },
      }),
    );
    return {
      entity: financeEntity,
      entityId: review.entityId,
      spendingCategoryId: spendingCategoryId,
      sideEffects: result.sideEffects,
    };
  });
}
