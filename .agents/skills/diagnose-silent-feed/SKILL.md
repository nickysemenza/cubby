---
name: diagnose-silent-feed
description: Investigate missing mail, Shop orders, bank imports or calendar updates when a household feed appears quiet.
---

# Diagnose a silent feed

1. Read `machinery_read.health_digest`. Check `meta.computedAt` and `meta.quietHoursActive`. From 11 PM to 7 AM Pacific, report the retained observation time and the next daytime check. A null snapshot means there is no retained reading.
2. During daytime, compare the source’s last observation with its expected cadence. Inbound mail and calendar changes arrive on demand. At `/system/sources`, check the affected mailbox, Shop window or bank import for evidence covering the missing date. A completed empty window and a gap in coverage have different meanings.
3. If evidence arrived, trace its shortcode with `entity_graph_read.trace`. Identify the last recorded step and the expected link that is missing. For CalDAV, report the publication time. Device receipt requires evidence from the device.
4. Check `/system/pipelines` for a running import, a scheduled retry or a request for member input. Report the affected source, last confirmed observation, next check or action, and who can take it.
