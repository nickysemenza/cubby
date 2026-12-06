---
name: record-work
description: Resolve Cubby record gaps over MCP or optionally group a batch under a Member session Run.
---

# Work records

Follow [session authority](../../../docs/guide/work-queue.md#session-authority) and [dependencies](../../../docs/guide/work-queue.md#dependencies-and-resumption).
Use [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) for record evidence.
Try `product_enrichment_read.fetch_page_markdown` (`{productId}` or `{url}`) for public Product URLs before Chrome. For login-gated sites, follow [retailer browser evidence](references/retailer-browser-evidence.md) (persistent Chrome CDP first, computer use fallback), ask the member to sign in if needed, and separate unavailable browser access from exceptions.

1. Read the record or page a cause in `machinery_read.gaps`. Direct member MCP edits need no leased session; optionally group batches with `run.member_session_start` / `run_read.member_session_read`.
2. Apply proved outcomes via the owning writer (`suggestions.research` for field evidence). For Email classification, page `purchase_import_read.mail_classification_queue` until `nextCursor` is null and call `purchase_import.classify_mail` with the `mail_read` checksum (`run` optional).
3. Read back receipts (call `run.member_session_complete` if grouped under a Run); recover lost import replies via `purchase_import_read.operation_status` and record unresolved causes under [open work](../../../docs/guide/work-queue.md#open-work).

When a checked Research gap has no public source or cannot be identified, call `data_exception.set_exception` (`research_no_public_source` or `research_not_identifiable`) with sources checked and `checkedAt` (or optional Run).
Work only still-open gaps on fresh records. Report duplicate Products or Vendors via `data_exception.report_research_duplicate` with comparison evidence and `checkedAt`.

Park last: record research waits after evidence writes using the fresh read time; attaching an image reopens the check.
