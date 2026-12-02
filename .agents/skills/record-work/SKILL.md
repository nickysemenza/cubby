---
name: record-work
description: Resolve assigned Cubby record gaps or start a Member session for a selected cause.
---

# Work assigned records

For a queue investigation or an interrupted session, follow the [operations procedure](../../../docs/agents/operations.md).
Use the [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) writer for the evidence on the record.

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
