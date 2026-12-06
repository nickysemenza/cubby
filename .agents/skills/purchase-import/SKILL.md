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

## Choose the original

| Source                                   | Procedure                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admitted Email                           | Follow the [Mail Run instructions](references/mail-import.md). Read its retained bytes and checksum.                                                                                                                                                                                                                                                                                                              |
| Missing order original or package notice | Follow [order mail](references/order-mail.md). Search the exact order in authorized sources; a package can corroborate identity without proving money.                                                                                                                                                                                                                                                            |
| Receipt photo                            | Use [receipt extraction](references/receipt-extraction.md) and the [extraction contract](references/extraction.md).                                                                                                                                                                                                                                                                                               |
| Signed-in retailer history or export     | Start with `work.retailer_shortlist`, gather source pages via [retailer browser evidence](../record-work/references/retailer-browser-evidence.md) (hardened Chrome CDP first) or local export parsing, run `work.retailer_preview` + `product_enrichment_read.bulk_product_candidates`, submit up to 50 orders in one `imports.ingest_retailer_capture`, and verify with one `work.capture_convergence` readback. |
| Possible duplicate order or Expense      | Use the [duplicate review](references/duplicates.md) before proposing a merge.                                                                                                                                                                                                                                                                                                                                    |
| Ownership or payment conflict            | Read the [settlement proof](references/financial-settlement.md). The mailbox, device, Run owner and search rank cannot establish who purchased or paid.                                                                                                                                                                                                                                                           |

Read tools (`entity_read`, `entity_graph_read`, `field_explanation`) all take uniform `{ action, input }` arguments with `{ entity, id }` selectors and support `action: "describe"`. Use `cubby call --batch` or Cloudflare Code Mode (`codemode`) when joining multiple readbacks. Read a Run with `run_read.work_snapshot`. For a targeted mailbox import,
use `purchase_import_read.mail_coverage` and `purchase_import_read.mail_match_preview`. Use
`purchase_import.controlled_mail_import` for a selected Vendor or owned Vendor Account.
A whole-mailbox `purchase_import.crawl_mail_history` requires Historical mailbox import on.
Only the member controls the household setting with
`purchase_import.set_mail_history`. Use the retained
original or signed-in retailer order detail for purchase facts, and first-party
retailer or manufacturer listings before general public search for catalog
identity. Name inaccessible originals in the
[Evidence wait](../../../docs/guide/work-queue.md#open-work); keep a signed-out
retailer or unavailable browser host distinct from a missing original.

## Prepare and commit an order

1. Establish the actual seller from the original and resolve its Vendor.
   Check a sender mapping against the printed seller. Shared domains, payment
   processors and a similar name are search hints. Use the accepted Vendor
   identity or the printed name; preserve an unresolved conflict. Read the
   account and purchaser evidence before assigning an owner.
2. Capture the printed order ID, date, items, quantities, prices, fees,
   credits, payments and total. Keep adjustments as adjustments. Preserve
   printed precision and currency. Missing money stays unknown. A free
   replacement requires evidence that it was free. A trial or an unpriced
   shipment alone establishes neither spending nor stock. Use publication of
   a Purchase header when supported while waiting for money evidence.
   Never delete cancelled or refunded Purchases; handle each lifecycle case explicitly:
   - **Fully cancelled (no charge):** retain the stable Purchase with `lifecycleDisposition: "cancelled"` and link signed cancellation offset Expenses to the same `Product` (net spend `$0.00`, net quantity `0`).
   - **Charged cancellation awaiting settlement:** retain the Purchase (`lifecycleDisposition: "cancelled"`), keep product-linked signed offsets netting spend to `$0.00` and quantity to `0`, and track expected refund legs per funding account.
   - **Full or partial refund / partial cancellation:** preserve original gross lines and actual tender; record signed negative offset lines linked to the returned/cancelled Product for only the refunded/cancelled portion
     ([financial settlement](references/financial-settlement.md#vendor-account-pages-beat-inference)).
3. Check existing Purchases before creating one. For multi-order retailer waves,
   call `work.retailer_preview` (up to 100 orders) in one set-based read to diff
   already-captured observations, existing Purchase and payment candidates,
   explicit unknown reasons, and deduplicated Product candidates before writing.
   Use the proved target or record why the source is distinct. Preserve explicit
   link decisions.
4. Prepare or capture normalized orders with stable line handles and literal
   source references (up to 50 orders per `imports.ingest_retailer_capture` or
   `purchase_import.prepare`). Deduplicate repeated line titles/SKUs across the
   batch once via `product_enrichment_read.bulk_product_candidates`. Use the same
   externalKey or operation ID to recover a request whose outcome is unknown.
   Examine every line requiring Product resolution. Prefer a verified issuer SKU
   or exact variant identifier. Compare brand, size, color, pack and bundle; a
   model family or similar title can suggest candidates but cannot select a
   different variant. Preserve an unknown identity when the source lacks it.
5. Commit or converge without a leased Member session.
   For `imports.ingest_retailer_capture`, evidence appends durably and wakes
   asynchronous reconciliation. For prepared file/mail Runs with complete
   resolutions, call `purchase_import.commit` or `run.commit_prepared` with its
   prepare operation ID. Balanced receipts matching spend, funder, beneficiary,
   and allocations to the cent auto-itemize; provenance-only refund mappings work
   when posted legs match. Check `operation_status` on interrupted writes,
   refresh stale preparations, and inspect partial-batch conflicts.
6. Verify the wave in one compact readback: call `work.capture_convergence`
   keyed by `runId` or `externalKeys` (`includeItems: true` only for unresolved
   keys) to confirm captured, materialized, itemized, settled, cancelled-zero-net,
   and unresolved totals. Verify conservation and the absence of a second order,
   line or charge using the [post-commit audit](references/audit.md). Enrich
   proven exact Products (including consumables) while the retailer source is
   open rather than deferring a second pass. Report receipts, remaining work and
   unexamined sources by public shortcode.

## Learn a Vendor

Record verified order senders, order URL template, receipt availability and
return window when the source establishes them. Keep variant-specific lookup
instructions and retailer access findings on the Vendor. Use its spending
profile and order-evidence settings for their declared purposes. A Vendor
website helps find orders and logos; it does not prove a purchase or purchaser.
Preserve a member's classifications and decisions.

For missing Product metadata follow [Product enrichment](../product-enrichment/SKILL.md).
