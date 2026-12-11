---
name: audit-ledger-data
description: Audit Cubby financial records for bad data (unattached expenses, duplicate purchases or expenses, misclassified payment-rail vendors, negative-quantity discards, unallocated P2P/Venmo charges), cross-check against MCP and local order evidence, and apply approved repairs over Cubby MCP.
---

# Audit ledger data

Run a read-only sweep of live Cubby financial records, cross-check anomalies against all available evidence, present bucketed recommendations for one-pass approval, and apply approved repairs strictly through Cubby MCP.

## 1. Read-only Cubby MCP sweep

Run all reads through Cubby MCP (no direct database access needed, so any household member can run this skill):

1. **Unattached non-zero Expenses**: read `entity_read.list` on `expense` with `purchaseId: ["__none__"]` and `costSign: ["positive", "negative"]` (or the `unattached` saved view). Ignore `$0.00` discards (`productQuantity < 0`) and `$0.00` free acquisitions unless a discard drives a Product's net quantity below zero (check via `entity_read.list` on `product` or `activity_read.report`).
2. **Integrity reports**: read `activity_read.report` (`countsOnly: true`, then per-detector `type`) for open ledger, quantity, or reconciliation defects.
3. **Unallocated P2P and payment-rail charges**: read `entity_read.list` on `financialTransaction` for unallocated Venmo/PayPal/Apple Cash inflows and outflows, and `entity_read.list` on `purchase` for charges booked under a payment rail (`PayPal`, `Venmo`) or a misclassified recurring merchant.

## 2. Cross-check evidence

Before classifying any anomaly, check every available source:

- Cubby MCP: `entity_read.list` on `purchase`, `expense`, and `financialTransaction` within ±7 days (matching on date, amount, and merchant/descriptor), `finance_read.match`, and `search_read.global`.
- Connected external MCP sources when available (Gmail MCP, Shop MCP) for order confirmations, split installments, or refunds.
- Local exports (e.g. Amazon `Order History.csv`, marketplace Seller Hub reports) for exact order IDs, gift-card splits, and withheld shipping labels.
- Signed-in portals via `pnpm cubby cdp` ([retailer browser evidence](../record-work/references/retailer-browser-evidence.md)) before asking the member to export reports; ask them to sign in if prompted.

## 3. Bucket findings and get approval

Sort every finding into discrete buckets with exact shortcodes, dates, and dollar totals:

- **Confirmed duplicates**: exact match to an already-booked Purchase/Expense. Note any `projectId`, `url`, or metadata to copy onto the surviving booked line before soft-deleting the duplicate.
- **Probable duplicates**: close match with a different amount or date. Show side-by-side details of each row and its candidate Purchase(s) before proposing deletion.
- **Unbooked matching bank charges**: an unallocated `FinancialTransaction` proves the spend. Propose creating a Purchase, attaching the Expense (adjusting cost if exact bank evidence differs), and allocating the FTX.
- **Partner-paid splits**: another household member paid the vendor and this member reimbursed half. Create a Purchase with the paying member as `purchaserOverrideId`; keep member-to-member `LedgerTransfer` evidence on its transfer, or allocate a partial reimbursement via `finance.allocate_settlement` with `acknowledgeConflicts`.
- **Anonymous / cash marketplace trades**: file under the channel Vendor (e.g. **Facebook Marketplace** `VEN-UTQ3`, **eBay** `VEN-ZAF8`) rather than inventing individual buyer or seller Vendors.
- **Marketplace net-settlement payouts**: reconcile marketplace inflows (`eBay`, `Tixr`, `Poshmark`, `Mercari`) mixing sale proceeds with withheld labels/fees, and catch card-billed seller labels double-counting shipping.
- **Wrong-vendor payment rails**: reassign Purchases from a payment rail or wrong merchant to the actual Vendor (and merge split-installment Purchases when they belong to one order).
- **Intentional / keep as-is**: `$0.00` discards and free acquisitions, `future = true` planned items, and cash entries with no matching evidence.

Ask for approval in one structured round (`ask_question` with a clear recommendation per bucket) before mutating any household money data.

## 4. Apply via Cubby MCP and verify

1. Execute every approved create, update, merge, delete, and allocation strictly through Cubby MCP (`entity` and `finance`).
2. Re-read the audited counts over Cubby MCP to confirm every approved bucket is cleared and no orphan spend or double-counted lines remain.
