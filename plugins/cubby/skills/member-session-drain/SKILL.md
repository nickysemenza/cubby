---
name: member-session-drain
description: Drain Cubby's agent work with one lead agent and parallel research workers on the member's own subscription. Use when a member asks to work through record gaps, run a Member session, or burn down the agent backlog across entities.
---

<!-- Generated from .agents/skills/member-session-drain/SKILL.md by apps/web/generator/claude-plugin.ts — do not edit. -->

The member-session-drain playbook lives on the Cubby MCP server so it matches the
deployed app. Call the Cubby connector's `playbook` tool with
`{"action": "get", "name": "member-session-drain"}` and follow the returned
instructions. Its relative links are repository paths: read the ones a step
needs with `{"action": "read", "path": "…"}`, passing a link's `#anchor` as
`heading`.

If the Cubby connector is not connected, ask the member to connect it
(`https://cubby.nickysemenza.com/api/mcp`) before continuing.
