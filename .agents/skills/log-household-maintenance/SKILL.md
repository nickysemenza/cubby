---
name: log-household-maintenance
description: Log completed or planned household chores, cleaning, servicing and repairs in Cubby. Resolve the annual Project and durable Product. Receive Inventory only on request.
---

# Log household maintenance

Search annual Projects by action, subject and year. Resolve ambiguity before writing. Use the work date for `completedOn` and deadlines for `due`. Default cleaning to `other` and appliance upkeep to `appliances` unless a closer trade fits.

Resolve the serviced Product by exact identity with `entity_read.resolve` or `product_enrichment_read.bulk_product_candidates`. Distinguish supplies from the item serviced. Verify manuals via `search_read.documents` and `image_read.read_document_text`. Create an owned Product once with verified identifiers and model. Record Price separately for a real offer.

## Completed work

Call `entity.record_maintenance_occurrence` with `projectId`, `name`, `trade`, `completedOn`, optional `subjectProductId` and a stable opaque `evidenceRef` identifying the original verified report. Keep the request and returned `correction`. Leave staged Pi decisions to the member.

- After a lost reply, reread Project Tasks and retry unchanged.
- For `created` or `existing`, verify status, date, Project and Product via `entity_read.get` with `resultDetail: "full"`.
- For `held`, read candidates. Reuse matching work. Only when evidence proves separate work from every candidate, retry the original request with the returned `distinctFrom` unchanged. Review changed candidates again. Ask only for missing facts.
- Only on explicit member request, use a member session to send the exact correction to `entity.correct_maintenance_occurrence`. After `corrected`, verify absence with `missing: "null"`. If uncertain, reread and retry unchanged. Preserve held or historical Tasks without a safe correction.

## Plans and supplies

List Project Tasks first. Use ordinary Task writes for plans and confirmed undated work. Batch independent writes in `entity.commands`. Inspect each result, retry `not_started`, review failures and reread uncertain outcomes.

Receive or move Inventory only when requested. Verify Product, Location and quantity before and after. Avoid duplicates. For unknown prior cost use an Expense with null cost and omit date. Report skipped Inventory or unresolved identity.
