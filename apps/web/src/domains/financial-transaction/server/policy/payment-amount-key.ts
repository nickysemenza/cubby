/**
 * The bank ledger publishes every posting under its exact USD movement key;
 * every payer uses the same key, before either side exists.
 */
export const paymentAmountKey = (amount: bigint) =>
  `payment:amount:USD:${amount}`;
