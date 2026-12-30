---
name: log-household-maintenance
description: Log completed or planned household maintenance in Cubby, connect it to the right annual Project and durable Product, and receive inventory only when the user asks. Use when the user reports chores, cleaning, servicing, repair, upkeep, or a durable item encountered while recording that work.
---

# Log household maintenance

Keep the maintenance record, product identity, and inventory receipt separate.

1. Find the annual maintenance Project by action, subject, and year. Search first; ask when multiple live Projects fit. A dated completed action is a done Task with `completedOn` on that day; keep its deadline separate (`due` for planned work).
2. List the Project's live Tasks once (`entity_read` `{ action: "list", input: { entity: "task", filters: { projectId } } }`), then compare proposed actions and subjects in memory. Reuse a clear same-date duplicate; another date is new.
3. Resolve the durable Product by exact identity (`product_enrichment_read.bulk_product_candidates` for batches, or `entity_read` `{ action: "resolve", input: { entity: "product", ... } }`) before setting `subjectProductId`. A cover, filter, cleaner, or accessory is not the maintained subject. Search manuals via `search_read.documents`, verify the passage and Product, and read details via `image_read.read_document_text` (`IMG-` code). Create a Product only when identity and ownership are established, in one `entity.create`, without inventing identifiers or model (create a `price` entity separately if you have a real offer).
4. Send independent Task writes in one `entity.commands` (or `cubby call --batch`) and inspect each ordered result: `not_started` can resubmit; `failed` needs a re-read and re-decision; unknown replies need a Project Task re-read before resending. Use `other` for cleaning and `appliances` for appliance upkeep when no closer trade fits.
5. Receive or move Inventory only when asked. Read the Product and Location (`entity_read` `{ action: "get", input: { entity, id } }`), avoid duplicates, and use `1 each` only when proved. Unknown-cost prior acquisitions become an Expense with `cost: null` and no `date`, not Inventory.

Read back affected rows in batched `entity_read` (`action: "list"`, `filters: { ids }`) or Code Mode. Confirm dates, status, Project, subject, quantity, and Location; report skipped inventory or unresolved identity plainly.
