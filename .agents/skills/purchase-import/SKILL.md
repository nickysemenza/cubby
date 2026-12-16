---
name: purchase-import
description: Import order Emails, receipts or vendor exports, configure a Vendor's import evidence, or reconcile an order with posted money.
---

# Purchase import

Use the source-backed import writer for an order. For a bank statement or
Monarch collection start with [financial evidence import](../financial-evidence-import/SKILL.md).
For a repayment use the [household ledger](references/household-ledger.md).
Follow Cubby's source convergence rules
and [session authority](../../../docs/guide/work-queue.md#session-authority).

For existing captures, account verification, file preview and outcome checks, follow [Retailer intake](../../../docs/guide/work-queue.md#retailer-intake).

Include exact Product creation, line links and verified parcel contents in the
initial grouped dry run. Resolve verified variants during import so later edits
do not disable receipt Undo. An empty catalog lookup alone proves neither a new
variant nor a match. Use `shipments.associate` with `parcelItem` only when the
parcel evidence uniquely identifies the approved quantity-one line.

## Choose the original

| Source                                   | Procedure                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admitted Email                           | Follow [Mail Run instructions](references/mail-import.md) with retained bytes and checksum.                                                                                                                                                                                                                                                        |
| Missing order original or package notice | Follow [order mail](references/order-mail.md). Search authorized sources; packages corroborate identity without proving money.                                                                                                                                                                                                                     |
| Receipt photo                            | Use [receipt extraction](references/receipt-extraction.md) and the [extraction contract](references/extraction.md).                                                                                                                                                                                                                                |
| Signed-in retailer history or export     | Run `work.retailer_shortlist`, gather pages via [retailer browser evidence](../record-work/references/retailer-browser-evidence.md) or exports, preview via `work.retailer_preview` + `product_enrichment_read.bulk_product_candidates`, submit up to 50 orders via `imports.ingest_retailer_capture`, and verify with `work.capture_convergence`. |
| Possible duplicate order or Expense      | Use [duplicate review](references/duplicates.md) before proposing a merge.                                                                                                                                                                                                                                                                         |
| Ownership or payment conflict            | Read [settlement proof](references/financial-settlement.md). Mailbox, device, Run owner, and rank cannot prove who bought or paid.                                                                                                                                                                                                                 |

Read tools (`entity_read`, `entity_graph_read`, `field_explanation`) take `{ action, input }` with `{ entity, id }` selectors and `action: "describe"`. Batch readbacks with `cubby call --batch` or Code Mode. Read Runs via `run_read.work_snapshot`. For targeted mail imports, use `purchase_import_read.mail_coverage`, `mail_match_preview`, and `purchase_import.controlled_mail_import`. Whole-mailbox `crawl_mail_history` requires Historical mailbox import on (`purchase_import.set_mail_history`). Prefer retained originals and first-party retailer pages before general search. Log inaccessible originals under [Evidence wait](../../../docs/guide/work-queue.md#open-work), separating signed-out retailers or browser gaps from missing originals.

## Prepare and commit an order

1. Establish the seller and resolve its Vendor against printed evidence; keep conflicts open and check account/purchaser evidence before assigning an owner.
2. Capture printed order ID, date, items, quantities, prices, fees, credits, payments, and total. Keep adjustments separate, preserve precision and currency, and leave missing money unknown. Free replacements need proof; unpriced shipments prove neither spend nor stock. Never delete cancelled or refunded Purchases:
   - **Fully cancelled (no charge):** retain the Purchase (`lifecycleDisposition: "cancelled"`) and link signed offset Expenses to the same `Product` (net `$0.00`, net qty `0`).
   - **Charged cancellation awaiting refund:** retain `lifecycleDisposition: "cancelled"`, keep product-linked signed offsets netting to `$0.00` / qty `0`, and track expected refund legs per account.
   - **Refund or partial cancellation:** keep original gross lines and tender; add signed product-linked offsets for only the returned/cancelled portion ([financial settlement](references/financial-settlement.md#vendor-account-pages-beat-inference)).
3. Check existing Purchases first. For multi-order retailer waves, call `work.retailer_preview` (up to 100 orders) once to diff existing observations, Purchases, payment candidates, unknown reasons, and deduplicated Product candidates. Preserve explicit link decisions.
4. Capture or prepare normalized orders with stable line handles, literal source refs, and printed structured identity fields (`brand`, `model`, `color`, `size`, `sizeSystem`, `fit`, `materialComposition` — omit any unprinted field) (up to 50 orders per `imports.ingest_retailer_capture` or `purchase_import.prepare`). Deduplicate batch titles/SKUs via `product_enrichment_read.bulk_product_candidates`. Reuse `externalKey` or `operationId` to recover unknown replies. Match by verified issuer SKU, `proofTier: "proven"` candidate, or exact variant (brand, model, size, color, pack); leave unknown identity open.
5. Commit without a leased Member session. `imports.ingest_retailer_capture` appends evidence durably and wakes reconciliation. For prepared file/mail Runs, call `purchase_import.commit` or `run.commit_prepared`. Exact-cent balanced receipts auto-itemize; provenance-only refund mappings work when posted legs match. Check `operation_status` on interrupted writes.
6. Verify the wave in one `work.capture_convergence` readback (`runId` or `externalKeys`; `includeItems: true` only for unresolved keys) checking captured, materialized, itemized, settled, cancelled-zero-net, and unresolved counts. Audit conservation via [post-commit audit](references/audit.md). Enrich proven exact Products while the retailer page is open. Report receipts, open work, and unexamined sources by shortcode.

## Learn a Vendor

Record verified senders, order URL templates, receipt availability, return windows, lookup hints, and access notes on the Vendor. A Vendor website helps locate orders and logos, not prove purchases. Preserve member classifications.

For Product metadata follow [Product enrichment](../product-enrichment/SKILL.md).
