---
name: record-work
description: Resolve Cubby record gaps over MCP or optionally group a batch under a Member session Run.
---

<!-- Generated from .agents/skills/record-work/SKILL.md by apps/web/generator/claude-plugin.ts — do not edit. -->

The record-work playbook lives on the Cubby MCP server so it matches the
deployed app. Call the Cubby connector's `playbook` tool with
`{"action": "get", "name": "record-work"}` and follow the returned
instructions. Its relative links are repository paths: read the ones a step
needs with `{"action": "read", "path": "…"}`, passing a link's `#anchor` as
`heading`.

If the Cubby connector is not connected, ask the member to connect it
(`https://cubby.nickysemenza.com/api/mcp`) before continuing.
