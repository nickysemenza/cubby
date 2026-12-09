---
name: record-work
description: Resolve Cubby record gaps over MCP or optionally group a batch under a Member session Run.
---

# Work records

Follow [session authority](../../../docs/guide/work-queue.md#session-authority) and [dependencies](../../../docs/guide/work-queue.md#dependencies-and-resumption). Use [Purchase import](../purchase-import/SKILL.md) or [Product enrichment](../product-enrichment/SKILL.md) for evidence.

Call `entity_read`, `entity_graph_read`, and `field_explanation` with `{ action, input }` (`{ entity, id }`; `action: "describe"` for schemas). Batch reads via `work.retailer_preview`, `product_enrichment_read.bulk_product_candidates`, `work.capture_convergence`, `cubby call --batch`, or Code Mode.

Call `product_enrichment_read.fetch_page_markdown` (`{ productId }` or `{ url }`) before Chrome; it returns `{ outcome: "ok" }` or `{ outcome: "unavailable", reason, nextAction }`. For login-gated sites, use [retailer browser evidence](references/retailer-browser-evidence.md) (Chrome CDP first, computer use fallback), ask the member to sign in, and separate browser unavailability from exceptions.

1. Read via `entity_read` (`action: "get"`) or the entity's `research-queue` saved view where one exists. Direct member writes need no lease; optionally group with `run.member_session_start` / `run_read.member_session_read`.
2. Write via the owning writer (`field_authority.research`, `imports.ingest_retailer_capture`). For Email triage, page `purchase_import_read.mail_classification_queue` until `nextCursor` is null and call `purchase_import.classify_mail` with the `mail_read` checksum.
3. Read back receipts (`work.capture_convergence`; `run.member_session_complete` if grouped); recover lost replies via `purchase_import_read.operation_status` and log open causes under [open work](../../../docs/guide/work-queue.md#open-work).

For sourceless or unidentifiable gaps, call `data_exception.set_exception` (`research_no_public_source` or `research_not_identifiable`) with sources and `checkedAt`. Work open gaps on fresh records; report duplicates via `data_exception.report_research_duplicate`. Park last with fresh read time; attaching an image reopens the check.
