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

| Source                                   | Procedure                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admitted Email                           | Follow the [Mail Run instructions](references/mail-import.md). Read its retained bytes and checksum.                                                                                                                                                                                                           |
| Missing order original or package notice | Follow [order mail](references/order-mail.md). Search the exact order in authorized sources; a package can corroborate identity without proving money.                                                                                                                                                         |
| Receipt photo                            | Use [receipt extraction](references/receipt-extraction.md) and the [extraction contract](references/extraction.md).                                                                                                                                                                                            |
| Signed-in retailer history or export     | Follow [retailer browser evidence](../record-work/references/retailer-browser-evidence.md) in Google Chrome via computer use (verify signed-in order history or ask the member to sign in). Enumerate every requested page and keep each order's stable external key, original and checksum through read-back. |
| Possible duplicate order or Expense      | Use the [duplicate review](references/duplicates.md) before proposing a merge.                                                                                                                                                                                                                                 |
| Ownership or payment conflict            | Read the [settlement proof](references/financial-settlement.md). The mailbox, device, Run owner and search rank cannot establish who purchased or paid.                                                                                                                                                        |

Read the Run with `run_read.work_snapshot`. For a targeted mailbox import,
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
3. Check existing Purchases before creating one. Resolve the printed ID against
   the accepted order-owner evidence (including any statement lump) before
   creating a new Purchase. Use the proved target or record why the source is
   distinct. Preserve explicit link decisions.
4. Prepare one extraction per order, with stable line handles and literal
   source references. Batch at most 50 orders. Use the same operation ID to
   recover a request whose outcome is unknown. Examine every line the writer
   marks as requiring Product resolution. Prefer a verified issuer SKU or
   exact variant identifier. Compare brand, size, color, pack and bundle;
   a model family or similar title can suggest candidates but cannot select
   a different variant. Preserve an unknown identity when the source lacks it.
5. Commit the retained preparation with its resolutions (no leased Member session required).
   A prepared file Run with complete resolutions accepts `run.commit_prepared` with its prepare operation ID and empty resolutions.
   Balanced receipts matching spend, funder, beneficiary, and allocations to the cent auto-itemize; MCP provenance-only refund mappings are allowed when posted legs match.
   Check `operation_status` on interrupted writes, refresh stale preparations, and inspect partial-batch conflicts.
6. Read the Purchase, Vendor Account, Expenses, linked evidence, quantities
   and payment associations back. Verify conservation and the absence of a
   second order, line or charge. Use the [post-commit audit](references/audit.md).
   Report receipts, remaining work and unexamined sources by public shortcode.

## Learn a Vendor

Record verified order senders, order URL template, receipt availability and
return window when the source establishes them. Keep variant-specific lookup
instructions and retailer access findings on the Vendor. Use its spending
profile and order-evidence settings for their declared purposes. A Vendor
website helps find orders and logos; it does not prove a purchase or purchaser.
Preserve a member's classifications and decisions.

For missing Product metadata follow [Product enrichment](../product-enrichment/SKILL.md).
