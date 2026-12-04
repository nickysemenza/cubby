---
name: record-work
description: Resolve assigned Cubby record gaps or start a Member session for a selected cause.
---

# Work assigned records

Follow [session authority](../../../docs/guide/work-queue.md#session-authority) and the [Work queue guide](../../../docs/guide/work-queue.md#dependencies-and-resumption).
Use [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) for record evidence.
When evidence requires a retailer or site account, follow [retailer browser evidence](references/retailer-browser-evidence.md): use Google Chrome via computer use, ask the member to sign in when signed out, and separate unavailable browser access from an exception.

1. Read the record or page a cause in `machinery_read.gaps`, claim selected codes with `run.member_session_start`, resume from `run_read.member_session_read`, and renew the 30-minute lease with `run.member_session_heartbeat`.
2. Apply proved outcomes through the owning writer (`suggestions.research` records field evidence). For Email classification, page `purchase_import_read.mail_classification_queue` until `nextCursor` is null (even after empty pages), claim selected codes, and call `purchase_import.classify_mail` with the `purchase_import_read.mail_read` checksum.
3. Read back receipts and call `run.member_session_complete`; recover lost import replies via `purchase_import_read.operation_status`, and record unresolved causes under [open work](../../../docs/guide/work-queue.md#open-work).

When a checked Research gap has no public source or cannot be identified, call `data_exception.set_exception` (`research_no_public_source` or `research_not_identifiable`) with sources checked and the assignment Run.
Work only gaps still open on the fresh record. Report suspected duplicate Products or Vendors via `data_exception.report_research_duplicate` with comparison evidence.

Park last: record research waits after evidence writes using the fresh read time; attaching an image reopens the check.
