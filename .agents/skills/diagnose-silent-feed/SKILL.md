---
name: diagnose-silent-feed
description: Investigate missing mail, Shop orders, bank imports or calendar updates when a household feed appears quiet.
---

# Diagnose a silent feed

1. Read `machinery_read.health_digest` and `machinery_read.scheduler_status` (or combine them in one Code Mode / `cubby call --batch` read). Check `meta.computedAt`, `meta.quietHoursActive`, daytime cadence windows, and any active provider gate / rate-limit wait reason. From 11 PM to 7 AM Pacific, report the retained observation time and the next daytime check. A null snapshot means there is no retained reading.
2. During daytime, compare the source’s last observation with its expected cadence using `observability_read.sources_overview` and `/system/sources`. Distinguish a paused mailbox (or disabled import setting), a completed empty window, a skipped/rate-limited Shop window, and a true gap in coverage. Inbound mail and calendar changes arrive on demand.
3. Separate evidence retained from pending reconciliation: if evidence arrived, trace it with uniform `entity_graph_read({ action: "trace", input: { entity, id } })` (or check a retailer capture wave with `work.capture_convergence`). Identify the last recorded step, any `lifecycleDisposition` (e.g. `cancelled`), and the expected link that is missing. For CalDAV, report the publication time; device receipt requires evidence from the device.
4. Check `machinery_read.background_work` and `/system/pipelines` for an active Run, queued scope, scheduled retry, or request for member input (`machinery_read.needs_you`). Report the affected source, last confirmed observation, wait or pause reason, next check or action, and who can take it.
