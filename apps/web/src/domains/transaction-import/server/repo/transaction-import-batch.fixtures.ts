import {
  recordSourceTransactionRecordsInput,
  type SourceTransactionRecordInput,
  type TransactionImportInput,
} from "@cubby/schemas/source-transaction-record";

export const transactionImportBatch = (
  fingerprint: string,
  rows: SourceTransactionRecordInput[],
  overrides: Partial<TransactionImportInput> & { complete?: boolean } = {},
) => {
  const { complete, ...importOverrides } = overrides;
  return recordSourceTransactionRecordsInput.parse({
    import: {
      source: "monarch",
      label: `Synthetic ${fingerprint}`,
      fingerprint,
      dateKind: "transaction",
      rowCountDeclared: rows.length,
      notes: null,
      ...importOverrides,
    },
    rows: rows.map((entry, index) => ({ rowPosition: index + 1, ...entry })),
    ...(complete ? { complete } : {}),
  });
};
