---
name: diagnose-silent-feed
description: Investigate missing mail, Shop orders, bank imports or calendar updates when a household feed appears quiet.
---

<!-- Generated from .agents/skills/diagnose-silent-feed/SKILL.md by apps/web/generator/claude-plugin.ts — do not edit. -->

The diagnose-silent-feed playbook lives on the Cubby MCP server so it matches the
deployed app. Call the Cubby connector's `playbook` tool with
`{"action": "get", "name": "diagnose-silent-feed"}` and follow the returned
instructions. Its relative links are repository paths: read the ones a step
needs with `{"action": "read", "path": "…"}`, passing a link's `#anchor` as
`heading`.

If the Cubby connector is not connected, ask the member to connect it
(`https://cubby.nickysemenza.com/api/mcp`) before continuing.
