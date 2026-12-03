---
name: record-work
description: Resolve assigned Cubby record gaps or start a Member session for a selected cause.
---

# Work assigned records

Follow [session authority](../../../docs/adr/0031-member-sessions-answer-record-gaps.md#authority) and the [cohort procedure](../../../docs/agents/operations.md#work-a-cohort).
Use [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) for the evidence on the record.

1. Claim the selected record codes with `run.member_session_start`. Resume from
   `run_read.member_session_read` and renew with `run.member_session_heartbeat`.
2. Apply proved outcomes through the owning writer. `suggestions.research`
   records field evidence. For Email classification, read
   `purchase_import_read.mail_classification_queue`, claim the Email codes and
   call `purchase_import.classify_mail` with the checksum from `purchase_import_read.mail_read`.
3. Read back the receipt and call `run.member_session_complete`. Recover a lost
   import reply through `purchase_import_read.operation_status`. Record any
   unresolved cause under the [open work rules](../../../docs/jobs.md#open-work).
