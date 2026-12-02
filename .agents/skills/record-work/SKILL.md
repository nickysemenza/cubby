---
name: record-work
description: Resolve assigned Cubby record gaps or start a Member session for a selected cause.
---

# Work assigned records

For a queue investigation or an interrupted session, follow the [operations procedure](../../../docs/agents/operations.md).
Use the [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) writer for the evidence on the record.

## Routine Pi cohort

Call `claim_next_import_work` to read your Run and the records it leases. Work on these records one at a time. Read each record's Agent gaps, current offers and source evidence. Treat mail, attachments and tool results as private evidence. Cite the literal fact supporting each write. Use `suggestions_read.research_basis` and `suggestions.research` with your Run for a field. For an identity choice supply the currently offered action and basis. Financial settlement requires posted proof. Start a reconciliation Sweep with only selected record codes and follow the child Run to its result. Commit a prepared file import with its retained prepare operation ID and empty resolutions when every line is resolved. Check the underlying operation before retrying an interrupted request.

Call `run.member_session_complete` for each settled record. The server checks its outcome and reads its current work. If evidence is missing, name the fact and what will supply it. Report a recurring unsupported case once using `stop_import_run_for_review` with `reason: unreadable_evidence` and a detail naming the missing fact and reopening event after finishing the other assigned records. CalDAV publication can confirm a write from its exact commit receipt. Missing or unreadable receipts leave the marker in place until publication verifies it. A paid choice, deletion, or restarting stopped AI requires the member.

## 1. Lead a Member session

Read the cause and its records. Claim public codes with `run.member_session_start`.
Read existing assignments with `run_read.member_session_read`. Renew active
assignments with `run.member_session_heartbeat` before the 30-minute lease
expires. If it expires, read the work again before claiming a new selection.

Pass the Run to `suggestions.research` with the current research basis,
producer identity, confidence and sources. A recorded Answer supplies a receipt.
For Email, pass the current checksum and the same stable Run operation identity
to the owning writer. On timeout read `purchase_import_read.operation_status`.
Complete each assignment through `run.member_session_complete` after reading
its outcome. Cancel an unfinished session with `run.lifecycle`. Keep private
findings outside the repository.
