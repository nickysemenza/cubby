---
name: record-work
description: Resolve assigned Cubby record gaps or start a Member session for a selected cause.
---

# Work assigned records

Follow [session authority](../../../docs/guide/work-queue.md#session-authority) and the [Work queue guide](../../../docs/guide/work-queue.md#dependencies-and-resumption).
Use [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) for the evidence on the record.

1. Read the record or page a cause in `machinery_read.gaps`. Claim the selected record codes with `run.member_session_start`. Resume from
   `run_read.member_session_read` and renew the 30-minute lease with `run.member_session_heartbeat`.
2. Apply proved outcomes through the owning writer. `suggestions.research`
   records field evidence. For Email classification, read
   `purchase_import_read.mail_classification_queue`. Follow `nextCursor` until
   it is null, including after an empty page. Claim the selected Email codes and
   call `purchase_import.classify_mail` with the checksum from `purchase_import_read.mail_read`.
3. Read back the receipt and call `run.member_session_complete`. Recover a lost
   import reply through `purchase_import_read.operation_status`. Record any
   unresolved cause under the [open work rules](../../../docs/guide/work-queue.md#open-work).

For a Research check that has no public source or cannot be identified, use
`data_exception.set_exception` with `research_no_public_source` or
`research_not_identifiable`, the sources checked, and the assignment's Run.
Work only the checks still missing on the fresh record. If two Products or
Vendors might be the same record, name both through
`data_exception.report_research_duplicate` and include the comparison evidence.

Park last. Record research waits after evidence writes and use the fresh read time.
An image attached after parking reopens the check.
