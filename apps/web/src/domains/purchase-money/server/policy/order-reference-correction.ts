import type {
  DecisionKind,
  DecisionActorKind,
  ProvenanceJson,
} from "@cubby/schemas/field-provenance";
import type { PurchaseUpdateData } from "@cubby/schemas/purchase";
import type { ExtractedPurchaseLine } from "@cubby/schemas/purchase-import";
import {
  moneyToMinor,
  nullableMinorToMoney,
} from "@cubby/schemas/values/money";
import { z } from "zod";

import { createAppError } from "~/server/errors/app-error";

import { importedLineMatchesExpense } from "./import-lines";
import { reviewedAttributionPrefix } from "./replacement-attributions";

export function staleOrderReferences(): never {
  throw createAppError(
    "RECORD_WORK_STALE",
    "Check the original order, expense links and shares again. The reviewed references must agree with one accepted order.",
  );
}

const shareRecord = z.strictObject({
  table: z.literal("ExpenseAttribution"),
  naturalKey: z.string(),
  values: z.strictObject({
    expenseId: z.uuid(),
    ledgerPartyId: z.uuid().nullable(),
    role: z.enum(["beneficiary", "funder"]),
    weight: z.number().int().positive(),
  }),
});

type Choice = {
  subject: string;
  slot: string;
  kind: DecisionKind;
  value: ProvenanceJson;
  actor: string | null;
  actorKind: DecisionActorKind;
  at: string;
  batch: string;
};
type Item = {
  id: string;
  purchaseId: string | null;
  productId: string | null;
  shortcode: string;
  name: string;
  cost: bigint | null;
  lineKind: string;
  productQuantity: number | null;
  economicRole: string;
  lineBasis: string;
  offsetsExpenseId: string | null;
};
type Share = {
  expenseId: string;
  deletedAt: Date | null;
  role: string;
  ledgerPartyId: string | null;
  weight: number;
};
type Source = {
  id: string;
  productBindings: readonly {
    lineIndex: number;
    stableLineId?: string | null;
    productId?: string | null;
  }[];
};
function sameBatch(a: Choice, b: Choice) {
  return (
    a.at === b.at &&
    a.batch === b.batch &&
    a.actor === b.actor &&
    a.actorKind === b.actorKind
  );
}

// Only an automated assignment and clear in the same transaction qualify.
// Undo appends the prior effective choice, never a second simultaneous pair.
function paired(choices: Choice[], expenseId: string) {
  const [first, second, third] = choices;
  if (
    !first ||
    !second ||
    first.actorKind === "member" ||
    !sameBatch(first, second) ||
    first.subject !== second.subject ||
    third?.at === first.at ||
    ![first, second].some((d) => d.kind === "none") ||
    ![first, second].some((d) => d.kind === "set" && d.value === expenseId)
  )
    staleOrderReferences();
  return first;
}

type Review = NonNullable<PurchaseUpdateData["lineReferenceCorrection"]>;

// The caller reads the full assignment history newest first, across all
// scopes of this accepted order. Never infer a choice from UUID ordering.
export function planOrderReferenceCorrection(
  order: Source,
  lines: readonly ExtractedPurchaseLine[],
  items: readonly Item[],
  shares: readonly Share[],
  records: readonly Choice[],
  request: Review,
) {
  const bySlot = new Map<string, Choice[]>();
  for (const d of records) {
    const rows = bySlot.get(d.slot);
    if (rows) rows.push(d);
    else bySlot.set(d.slot, [d]);
  }
  const changes = new Map<string, { prior: Choice; value: Choice["value"] }>();
  const used = new Set<string>();
  const missing = new Set<string>();
  for (const input of request.lines) {
    const line = lines[input.lineIndex];
    const bindings = order.productBindings.filter(
      (b) => b.lineIndex === input.lineIndex,
    );
    if (!line || bindings.length !== 1) staleOrderReferences();
    const slot =
      "line-record:" + (bindings[0]!.stableLineId ?? input.lineIndex);
    const candidates = items.filter((e) =>
      importedLineMatchesExpense(
        {
          title: e.name,
          amount: nullableMinorToMoney(e.cost),
          lineKind: e.lineKind,
          productQuantity: e.productQuantity,
        },
        line,
      ),
    );
    const [item] = candidates;
    if (
      !item ||
      !item.purchaseId ||
      (bindings[0]!.productId && bindings[0]!.productId !== item.productId) ||
      candidates.length !== 1 ||
      item.shortcode !== input.expenseId ||
      item.name !== input.name ||
      item.cost !== moneyToMinor(input.amount) ||
      item.economicRole !== "vendor" ||
      item.lineBasis !== "item_line" ||
      item.offsetsExpenseId ||
      items.some((e) => e.offsetsExpenseId === item.id) ||
      used.has(item.id) ||
      changes.has(slot)
    )
      staleOrderReferences();
    if (
      order.productBindings.some(
        (b) =>
          b.lineIndex !== input.lineIndex &&
          "line-record:" + (b.stableLineId ?? b.lineIndex) === slot,
      )
    )
      staleOrderReferences();
    used.add(item.id);
    const choices = bySlot.get(slot) ?? [];
    if (
      choices.some(
        (d) => d.subject === "purchaseEvent:purchase:" + item.purchaseId,
      )
    )
      staleOrderReferences();
    const prior = paired(choices.slice(request.undoEntryKey ? 1 : 0), item.id);
    if (
      [...bySlot].some(
        ([other, choices]) =>
          other !== slot &&
          other.startsWith("line-record:") &&
          choices[0]?.value === item.id,
      )
    )
      staleOrderReferences();
    changes.set(slot, { prior, value: item.id });
    const prefix =
      "record:ExpenseAttribution:" +
      reviewedAttributionPrefix(order.id) +
      input.lineIndex +
      ":";
    const actual = shares.filter(
      (s) => s.expenseId === item.id && !s.deletedAt,
    );
    if (
      actual.length !== input.missingShares ||
      [...bySlot.keys()].filter((k) => k.startsWith(prefix)).length !==
        actual.length
    )
      staleOrderReferences();
    let provisional: string | undefined;
    for (const share of actual) {
      const key =
        prefix + share.role + ":" + (share.ledgerPartyId ?? "unattributed");
      const rows = bySlot.get(key) ?? [];
      const previous = rows[request.undoEntryKey ? 1 : 0];
      if (
        !previous ||
        previous.kind !== "set" ||
        previous.subject !== "purchaseEvent:purchase:" + item.purchaseId ||
        !sameBatch(prior, previous) ||
        changes.has(key)
      )
        staleOrderReferences();
      const parsed = shareRecord.safeParse(previous.value).data;
      if (
        !parsed ||
        (provisional !== undefined &&
          provisional !== parsed.values.expenseId) ||
        rows[request.undoEntryKey ? 2 : 1]?.at === previous.at ||
        "record:ExpenseAttribution:" + parsed.naturalKey !== key ||
        parsed.values.weight !== share.weight ||
        parsed.values.role !== share.role ||
        parsed.values.ledgerPartyId !== share.ledgerPartyId
      )
        staleOrderReferences();
      provisional = parsed.values.expenseId;
      missing.add(provisional);
      changes.set(key, {
        prior: previous,
        value: { ...parsed, values: { ...parsed.values, expenseId: item.id } },
      });
    }
  }
  return { changes, missing };
}
