import { type ExpenseId, type PurchaseId } from "@cubby/schemas/identifiers";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { groupBy, isEqual } from "es-toolkit";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  decision,
  evidenceBinding,
  recordKey,
} from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";
import {
  expense,
  expenseAttribution,
  importSourceProduct,
  ledgerParty,
} from "~/server/db/retained-tables";
import {
  entityAttachment,
  ledgerSourceClaim,
} from "~/server/db/retained-tables";
import {
  recordedAttributionMargins,
  replacementAttributions,
} from "~/server/domains/purchase-money/policy/replacement-attributions";
import { replacementLineFields } from "~/server/domains/purchase-money/policy/replacement-lines";
import { acceptedOrderLinesBoundToSql } from "~/server/domains/purchase-money/repo/accepted-order-read";

const fields = {
  projectId: "projects",
  spendingCategoryId: "spending categories",
  trade: "trades",
  productId: "Products",
  productQuantity: "Product quantities",
  bookingTransactionCode: "booking transaction codes",
  notes: "notes",
  url: "URLs",
} as const;
type Fields = Pick<typeof expense.$inferSelect, keyof typeof fields>;
type Share = Pick<
  typeof expenseAttribution.$inferSelect,
  "role" | "ledgerPartyId" | "weight"
>;
type LineDecision = Pick<
  typeof decision.$inferSelect,
  "channel" | "field" | "kind" | "value"
>;
const assignmentOnlyFields = {
  name: "names",
  date: "Expense dates",
  costType: "cost types",
  cost: "amounts",
  lineKind: "line roles",
  lineBasis: "line bases",
  economicRole: "economic roles",
  future: "planned states",
} as const;
type LineFields = Fields &
  Pick<typeof expense.$inferSelect, keyof typeof assignmentOnlyFields>;
const carryFields = Object.keys(fields).filter((key): key is keyof Fields =>
  Object.hasOwn(fields, key),
);
const assignmentFields = Object.keys(assignmentOnlyFields).filter(
  (key): key is keyof typeof assignmentOnlyFields =>
    Object.hasOwn(assignmentOnlyFields, key),
);

export const receiptLineBlocker =
  "owns a receipt line that needs source convergence";

export type BookingLine = LineFields &
  Pick<
    typeof expense.$inferSelect,
    | "id"
    | "shortcode"
    | "cost"
    | "lineKind"
    | "future"
    | "economicRole"
    | "lineBasis"
  > & {
    fallback: Pick<Fields, "projectId" | "trade" | "spendingCategoryId">;
    shares: Share[];
    decisions: LineDecision[];
    retirementBlockers: string[];
  };

export type BookingLineCarry = {
  from: BookingLine;
  to: BookingLine;
  values: Partial<LineFields>;
  shares: Share[];
  vetoes: { field: string; value: NonNullable<LineDecision["value"]> }[];
};

export function readFoldLines(
  db: RepositoryQueryClient,
  purchaseIds: PurchaseId[],
  options: { lock?: boolean; orderByShortcode?: boolean } = {},
) {
  const query = db
    .select({
      purchaseId: expense.purchaseId,
      id: expense.id,
      shortcode: expense.shortcode,
      projectId: expense.projectId,
      spendingCategoryId: expense.spendingCategoryId,
      trade: expense.trade,
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      bookingTransactionCode: expense.bookingTransactionCode,
      notes: expense.notes,
      url: expense.url,
      name: expense.name,
      date: expense.date,
      costType: expense.costType,
      cost: expense.cost,
      lineKind: expense.lineKind,
      lineBasis: expense.lineBasis,
      economicRole: expense.economicRole,
      future: expense.future,
    })
    .from(expense)
    .where(and(inArray(expense.purchaseId, purchaseIds), notDeleted(expense)));
  const ordered = options.orderByShortcode
    ? query.orderBy(expense.shortcode)
    : query;
  return options.lock ? ordered.for("update") : ordered;
}

export async function readFoldLineShares(
  db: RepositoryQueryClient,
  expenseIds: ExpenseId[],
) {
  if (!expenseIds.length) return [];
  return db
    .select({
      expenseId: expenseAttribution.expenseId,
      role: expenseAttribution.role,
      ledgerPartyId: expenseAttribution.ledgerPartyId,
      weight: expenseAttribution.weight,
      partyCode: ledgerParty.shortcode,
    })
    .from(expenseAttribution)
    .leftJoin(
      ledgerParty,
      and(
        eq(expenseAttribution.ledgerPartyId, ledgerParty.id),
        notDeleted(ledgerParty),
      ),
    )
    .where(
      and(
        inArray(expenseAttribution.expenseId, expenseIds),
        notDeleted(expenseAttribution),
      ),
    );
}

export function readFoldLineClaims(
  db: RepositoryQueryClient,
  expenseIds: ExpenseId[],
) {
  return db
    .select({ id: ledgerSourceClaim.expenseId })
    .from(ledgerSourceClaim)
    .where(
      and(
        inArray(ledgerSourceClaim.expenseId, expenseIds),
        notDeleted(ledgerSourceClaim),
      ),
    );
}

export async function readBookingLineFacts(
  db: RepositoryQueryClient,
  expenseIds: ExpenseId[],
  purchaseIds: PurchaseId[],
): Promise<{
  shares: Record<string, Share[]>;
  decisions: Record<string, LineDecision[]>;
  blockers: Record<string, string[]>;
  parties: { id: string; shortcode: string }[];
}> {
  if (!expenseIds.length)
    return { shares: {}, decisions: {}, blockers: {}, parties: [] };
  const shares = await readFoldLineShares(db, expenseIds);
  const idBySubject = new Map(expenseIds.map((id) => [`expense:${id}`, id]));
  const subjects = [...idBySubject.keys()];
  const decisions = await db
    .selectDistinctOn([decision.subject, decision.channel, decision.slot], {
      subject: decision.subject,
      other: decision.other,
      channel: decision.channel,
      field: decision.field,
      kind: decision.kind,
      value: decision.value,
    })
    .from(decision)
    .where(
      or(
        inArray(decision.subject, subjects),
        inArray(decision.other, subjects),
      ),
    )
    .orderBy(
      decision.subject,
      decision.channel,
      decision.slot,
      desc(decision.at),
      desc(decision.id),
    );
  const claims = await readFoldLineClaims(db, expenseIds);
  const bindings = await db
    .select({ id: importSourceProduct.expenseId })
    .from(importSourceProduct)
    .where(inArray(importSourceProduct.expenseId, expenseIds));
  const acceptedLines = await db.execute<{ id: string }>(sql`
    SELECT DISTINCT accepted."expenseId" AS id
    FROM ${acceptedOrderLinesBoundToSql((id) => inArray(id, purchaseIds))} accepted
    WHERE ${inArray(sql`accepted."expenseId"`, expenseIds)}
  `);
  // A scope can publish a receipt line whose stable identity is absent from the
  // current display projection. Retiring it could let a revised receipt re-key it.
  const sourceLines = await db
    .selectDistinct({ id: recordKey.entityId })
    .from(recordKey)
    .innerJoin(
      evidenceBinding,
      and(
        eq(evidenceBinding.factKind, "orderObservation"),
        or(
          and(
            eq(evidenceBinding.scopeKind, recordKey.scopeKind),
            eq(evidenceBinding.scopeKey, recordKey.scopeKey),
          ),
          eq(evidenceBinding.eventKey, recordKey.scopeKey),
        ),
      ),
    )
    .where(
      and(
        eq(recordKey.entity, "expense"),
        inArray(recordKey.entityId, expenseIds),
        isNull(recordKey.rejectedAt),
        isNull(recordKey.mergedAt),
        sql`${recordKey.naturalKey} NOT LIKE 'manual:%' AND ${recordKey.naturalKey} NOT LIKE 'supplemental:%'`,
      ),
    );
  const attachments = await db
    .select({ id: entityAttachment.entityId })
    .from(entityAttachment)
    .where(
      and(
        inArray(entityAttachment.entityId, expenseIds),
        notDeleted(entityAttachment),
      ),
    );
  const owners = await db
    .select({ id: recordKey.entityId })
    .from(recordKey)
    .where(
      and(
        eq(recordKey.entity, "expense"),
        inArray(recordKey.entityId, expenseIds),
        isNull(recordKey.rejectedAt),
        isNull(recordKey.mergedAt),
      ),
    );
  const owned = new Set(owners.map(({ id }) => id));
  const blockers: Record<string, string[]> = {};
  const block = (rows: readonly { id: string | null }[], reason: string) => {
    for (const { id } of rows)
      if (id !== null) (blockers[id] ??= []).push(reason);
  };
  block(
    claims,
    "has a ledger source claim that could be revived on a new Expense",
  );
  block([...acceptedLines.rows, ...sourceLines], receiptLineBlocker);
  block(bindings, "has a legacy receipt link that needs reconciliation");
  block(attachments, "has linked attachments that cannot be carried");
  block(
    expenseIds.filter((id) => !owned.has(id)).map((id) => ({ id })),
    "has no live purchase-event owner",
  );
  const active = decisions.filter((row) => row.kind !== "release");
  const linked = active.flatMap((row) =>
    row.channel === "identity"
      ? [row.subject, row.other].flatMap((subject) => {
          const id = subject && idBySubject.get(subject);
          return id ? [{ id }] : [];
        })
      : [],
  );
  block(
    linked,
    "has a recorded identity link or distinction that needs review",
  );
  return {
    shares: groupBy(shares, (row) => row.expenseId),
    decisions: groupBy(active, (row) => idBySubject.get(row.subject) ?? ""),
    blockers,
    parties: shares.flatMap(({ ledgerPartyId, partyCode }) =>
      ledgerPartyId !== null && partyCode !== null
        ? [{ id: ledgerPartyId, shortcode: partyCode }]
        : [],
    ),
  };
}

const keyOf = (line: BookingLine) =>
  JSON.stringify([
    line.cost?.toString(),
    line.lineKind,
    line.economicRole,
    line.future,
  ]);

function matchLines(dropped: BookingLine[], kept: BookingLine[]) {
  const buckets = groupBy(kept, keyOf);
  const pairs: [BookingLine, BookingLine][] = [];
  const name = (line: BookingLine) => line.name.trim().toLowerCase();
  for (const [key, sources] of Object.entries(groupBy(dropped, keyOf))) {
    const targets = buckets[key] ?? [];
    if (sources.length !== targets.length) return null;
    const unmatched = [];
    for (const from of sources) {
      const named = targets.filter((to) => name(to) === name(from));
      if (
        named.length === 1 &&
        sources.filter((line) => name(line) === name(from)).length === 1
      ) {
        pairs.push([from, named[0]!]);
        targets.splice(targets.indexOf(named[0]!), 1);
      } else unmatched.push(from);
    }
    if (unmatched.length > 1) return null;
    if (unmatched[0] && targets[0]) pairs.push([unmatched[0], targets[0]]);
  }
  return pairs;
}

const sameShares = (left: Share[], right: Share[]) => {
  const total = (rows: Share[]) =>
    rows.reduce((sum, row) => sum + BigInt(row.weight), 0n);
  const leftWeight = total(left);
  const rightWeight = total(right);
  return (
    left.length === right.length &&
    left.every((row) =>
      right.some(
        (other) =>
          other.ledgerPartyId === row.ledgerPartyId &&
          BigInt(row.weight) * rightWeight ===
            BigInt(other.weight) * leftWeight,
      ),
    )
  );
};

const assignment = (line: BookingLine, field: string) =>
  line.decisions.find(
    (row) => row.channel === "assignment" && row.field === field,
  );

export function planBookingLineRetirement(
  dropped: BookingLine[],
  kept: BookingLine[],
  parties: { id: string; shortcode: string }[],
  sourceBindings?: ReadonlyMap<ExpenseId, ExpenseId>,
  acrossFx = false,
) {
  const reasons = dropped.flatMap((line) =>
    line.retirementBlockers
      .filter(
        (reason) =>
          reason !== receiptLineBlocker || !sourceBindings?.has(line.id),
      )
      .map((reason) => `${line.shortcode} ${reason}.`),
  );
  const lump = dropped.length === 1 && kept.length > 1 ? dropped[0] : undefined;
  const singleAcrossFx: [BookingLine, BookingLine][] | null =
    acrossFx && dropped.length === 1 && kept.length === 1
      ? [[dropped[0]!, kept[0]!]]
      : null;
  const pairs = lump
    ? kept.map((to): [BookingLine, BookingLine] => [lump, to])
    : sourceBindings
      ? dropped.flatMap((from): [BookingLine, BookingLine][] => {
          const to = kept.find(
            (line) => line.id === sourceBindings.get(from.id),
          );
          return to && keyOf(from) === keyOf(to) ? [[from, to]] : [];
        })
      : (singleAcrossFx ?? matchLines(dropped, kept));
  if (!pairs || (sourceBindings && pairs.length !== dropped.length))
    return {
      reasons: [
        ...reasons,
        "Expense lines cannot be paired unambiguously by amount and role.",
      ],
      carries: [],
    };
  if (
    lump &&
    !kept.some((line) => line.lineKind === "principal") &&
    (lump.projectId ||
      lump.spendingCategoryId ||
      lump.fallback.projectId ||
      lump.fallback.spendingCategoryId)
  )
    reasons.push(
      `${lump.shortcode} has item fields that require a principal Expense.`,
    );
  if (lump?.productId)
    reasons.push(
      `${lump.shortcode} has a Product acquisition that cannot be split across items.`,
    );
  const replacementShares =
    lump &&
    replacementAttributions({
      allocations: recordedAttributionMargins({
        expenses: [lump],
        parties,
        attributions: lump.shares.map((row) => ({
          ...row,
          expenseId: lump.id,
          deletedAt: null,
        })),
      }),
      lines: kept.map((line) => ({ amountMinor: line.cost })),
    });
  if (lump?.shares.length && !replacementShares?.length)
    reasons.push(
      `${lump.shortcode} has recorded shares that cannot be split across these items.`,
    );

  const carries = pairs.map(([from, to], index): BookingLineCarry => {
    const values: Partial<LineFields> = {};
    const vetoes: BookingLineCarry["vetoes"] = [];
    const conflict = (detail: string) =>
      reasons.push(`${from.shortcode} and ${to.shortcode} ${detail}.`);
    const resolved = (line: BookingLine): LineFields => ({
      ...line,
      projectId: line.projectId ?? line.fallback.projectId,
      trade: line.trade ?? line.fallback.trade,
      spendingCategoryId:
        line.spendingCategoryId ?? line.fallback.spendingCategoryId,
    });
    const currentFields = resolved(to);
    const sourceFields = resolved(from);
    const replacement =
      lump &&
      replacementLineFields({
        aggregate: sourceFields,
        title: to.name,
        costMinor: to.cost,
        lineKind: to.lineKind,
      });
    const incomingFields = replacement
      ? {
          ...sourceFields,
          projectId: replacement.projectId,
          spendingCategoryId: replacement.spendingCategoryId,
          trade: replacement.trade,
          bookingTransactionCode: replacement.bookingTransactionCode,
          notes: replacement.notes,
        }
      : sourceFields;
    function carry<K extends keyof LineFields>(
      field: K,
      label: string,
      compare = true,
    ) {
      const incoming = incomingFields[field];
      const current = currentFields[field];
      const sourceChoice = assignment(from, field);
      const targetChoice = assignment(to, field);
      if (!compare && !sourceChoice) return;
      if (
        incoming !== current &&
        ((incoming !== null && current !== null) ||
          (sourceChoice?.kind === "none" && current !== null) ||
          (targetChoice?.kind === "none" && incoming !== null))
      ) {
        conflict(`have conflicting ${label}`);
      } else if (
        (incoming !== null && to[field] === null) ||
        (sourceChoice && !targetChoice)
      ) {
        values[field] = incoming;
      }
    }
    const replacesItemField = (field: string) =>
      !lump ||
      (field !== "productId" &&
        field !== "productQuantity" &&
        (to.lineKind === "principal" ||
          !["projectId", "spendingCategoryId"].includes(field)));
    for (const field of carryFields)
      if (replacesItemField(field)) carry(field, fields[field]);
    if (!lump)
      for (const field of assignmentFields)
        carry(
          field,
          assignmentOnlyFields[field],
          field === "date" && from.productId !== null,
        );
    for (const choice of from.decisions) {
      const field = choice.field;
      if (
        choice.channel === "veto" &&
        !lump &&
        field &&
        Object.hasOwn(fields, field) &&
        choice.value != null
      ) {
        const key = carryFields.find((candidate) => candidate === field)!;
        if (isEqual(values[key] ?? to[key], choice.value)) {
          conflict(`have conflicting decisions for ${field}`);
        } else {
          vetoes.push({ field, value: choice.value });
        }
      } else if (
        choice.channel === "assignment" &&
        field &&
        (field === "purchaseId" ||
          (!lump && Object.hasOwn(assignmentOnlyFields, field)) ||
          (Object.hasOwn(fields, field) && replacesItemField(field)) ||
          (lump &&
            to.lineKind !== "principal" &&
            ["projectId", "spendingCategoryId"].includes(field) &&
            kept.some((line) => line.lineKind === "principal")))
      ) {
        // The destination's assignment is either equivalent or included in values.
      } else if (choice.channel !== "identity") {
        conflict(
          `have a decision for ${field ?? choice.channel} that cannot be carried`,
        );
      }
    }
    for (const choice of to.decisions) {
      if (choice.channel !== "veto" || !choice.field) continue;
      const field = [...carryFields, ...assignmentFields].find(
        (candidate) => candidate === choice.field,
      );
      if (field && field in values && isEqual(values[field], choice.value))
        conflict(`have conflicting decisions for ${field}`);
    }
    const incomingShares = replacementShares
      ? replacementShares
          .filter((row) => row.lineIndex === index)
          .flatMap((row) => {
            const party =
              row.partyId === null
                ? null
                : from.shares.find(
                    (share) => share.ledgerPartyId === row.partyId,
                  )?.ledgerPartyId;
            if (party === undefined) return [];
            return [
              {
                role: row.role,
                ledgerPartyId: party,
                weight: Number(row.weightMinor),
              },
            ];
          })
      : from.shares;
    const shares: Share[] = [];
    for (const role of ["beneficiary", "funder"] as const) {
      const incoming = incomingShares.filter((row) => row.role === role);
      const current = to.shares.filter((row) => row.role === role);
      if (!incoming.length) continue;
      if (!current.length) shares.push(...incoming);
      else if (!sameShares(incoming, current))
        conflict(`have conflicting ${role} shares`);
    }
    return { from, to, values, shares, vetoes };
  });
  return { reasons: [...new Set(reasons)], carries };
}
