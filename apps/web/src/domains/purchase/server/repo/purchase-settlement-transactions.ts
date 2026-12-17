import {
  type FinancialTransactionRawOut,
  financialTransactionRawOut,
} from "@cubby/schemas/entity-contracts/financialTransaction";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { uniq } from "es-toolkit";

import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { ENTITY_KERNEL_BINDINGS } from "~/server/generated/entity-kernel-runtime.gen";

/**
 * The statement entries a settlement review shows, read as one set: one
 * scaffold read for every candidate instead of one record read each, so a
 * review holds one pool connection however many candidates it ranks.
 *
 * Quality is evaluated live, as the single-record read does, so a candidate
 * reads the same here as on its own page. The result is keyed by the ids as
 * given; a missing id throws, as the single-record read did.
 */
export async function loadSettlementTransactions(
  context: EntityKernelContext,
  transactionIds: readonly string[],
): Promise<Map<string, FinancialTransactionRawOut>> {
  const codes = new Map(
    transactionIds.map(
      (id) => [id, parseShortcodeFor("financialTransaction", id)] as const,
    ),
  );
  if (codes.size === 0) return new Map();
  const binding = ENTITY_KERNEL_BINDINGS.financialTransaction;
  const { data } = await binding.repository.scaffold.get(
    context.db,
    uniq([...codes.values()]),
    undefined,
    { actor: context.actorContext, usdaClient: context.usdaClient },
    { qualitySource: "live" },
  );
  const byCode = new Map<string, FinancialTransactionRawOut>();
  for (const row of data) {
    const transaction = financialTransactionRawOut.parse(
      binding.schemas.repositoryDetail.parse(row),
    );
    byCode.set(transaction.id, transaction);
  }
  return new Map(
    [...codes].map(([id, code]) => {
      const transaction = byCode.get(code);
      if (!transaction)
        throw new Error(
          "Entity kernel returned the wrong financial transaction detail",
        );
      return [id, transaction] as const;
    }),
  );
}

export async function loadSettlementTransaction(
  context: EntityKernelContext,
  transactionId: string,
) {
  return (await loadSettlementTransactions(context, [transactionId])).get(
    transactionId,
  )!;
}
