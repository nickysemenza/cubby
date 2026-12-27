# Record a historical sale

1. Confirm the item, prior ownership, and completed sale from the member or
   original evidence. Resolve the exact Product and look for its existing
   acquisition and sale Expenses in `entity_read.list` (`filters.productId`).
   For marketplace sales, check the Purchase by vendor and order ID too.
   Reuse matching records, including on retry after an uncertain reply.
2. Use `historical` for the photo group to retain evidence without receiving
   stock. Resolve or create the Product before writing its Expenses. When a
   confirmed acquisition is missing and its price is unknown, call `entity.create`
   with `entity: "expense"` and `data` containing `name`, the applicable `costType` and `trade` (for example,
   `costType: "tools"`, `trade: "other"` for personal equipment),
   `productId` (the Product shortcode), `productQuantity: 1`, `cost: null`,
   and `date: null`. Use a confirmed acquisition day when available. Record
   the source in `notes`.
3. Record the missing sale through `entity.create` with the same Expense fields
   and `productQuantity: -1`. Use the verified sale day and negative proceeds
   for `date` and `cost`. Unknown values stay `null`. If proceeds are known
   but the day is missing, retain the evidence and wait to book the amount
   because a nonzero `cost` requires a date. For marketplace orders, use
   [verified order earnings](../../purchase-import/references/financial-settlement.md#sale-proceeds)
   as proceeds. Link the confirmed Purchase via `purchaseId`. When it is
   missing and the order and earnings are verified, create the Purchase first
   with `vendorId`, `orderId`, `date`, and `statedTotal` (negative earnings).
   Match payouts only against separate settlement evidence. Leave a missing
   deposit open.
4. Read back the Product and both Expenses. One acquired and one sold should
   net to zero for this pair without new inventory. Hold conflicting stock or
   ledger evidence for review. When better evidence arrives, use `entity.update`
   on the existing Expense. If an original purchase line already carries the
   acquisition, reconcile the placeholder before counting another unit.
   Keep both Expense IDs and sources for review. Under [session authority](../../../../docs/guide/work-queue.md#session-authority),
   `entity.delete` with `entity: "expense"` and `ids` can undo newly created
   standalone lines. Check dependent Purchase, settlement, and evidence links
   first, and read back the ledger after undo.
