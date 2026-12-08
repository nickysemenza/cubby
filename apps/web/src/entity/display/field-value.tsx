import type { ComponentProps } from "react";
import { z } from "zod";

import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { NoneValue } from "~/ui/primitives/none-value";

export function renderMoneyValue(
  value: number | null | undefined,
  options?: Omit<ComponentProps<typeof CurrencyValue>, "value">,
) {
  return value == null ? (
    <NoneValue />
  ) : (
    <CurrencyValue value={value} {...options} />
  );
}

const SETTLED_STATUSES = new Set([
  "done",
  "completed",
  "complete",
  "cancelled",
  "canceled",
  "finished",
  "skipped",
  "closed",
]);
const settledRecord = z.looseObject({
  status: z.string().nullish(),
  completedAt: z.unknown().optional(),
});

/**
 * Whether a date field is a deadline the record still owes: a `dueDate`-keyed
 * field on a record that is neither settled by status nor completed.
 */
export function isOpenDeadline(key: string, record: unknown): boolean {
  if (!/(^d|D)ue(End)?Date$/.test(key)) return false;
  return isUnsettledRecord(record);
}

export function isUnsettledRecord(record: unknown): boolean {
  const parsed = settledRecord.safeParse(record);
  if (!parsed.success) return true;
  const { status, completedAt } = parsed.data;
  if (status && SETTLED_STATUSES.has(status.toLowerCase())) return false;
  return completedAt === undefined || completedAt === null;
}
