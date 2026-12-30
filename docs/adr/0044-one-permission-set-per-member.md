# ADR 0044: One permission set per member

Status: Accepted December 30, 2026.

## Decision

A member's permissions belong to the member, however they act. The web app,
the native app, an agent they connected over MCP and their own API key can all
do exactly the same things, including managing another household member's
settings.

`isDirectMember` in `server/lib/member-actor.ts` is the only test for this.
Three kinds of caller are not the member, even though they carry a member's
user id:

- a delegated Run, which holds only its Run's grant
- a Cubby agent (`pi:` or the in-app `member-pi:`), which has its own limits
- the system, for scheduled and background work

The in-app agent asks before a change that needs approval. An approved change
then runs as the member.

Do not refuse a member by `channel`, `oauthClientId`, `sessionId` or the mere
presence of an `agentId`. Those record how a change was made, and history keeps
them. An operation that is missing from the MCP catalog is a gap in the tools,
not a permission.

## Why

Settings had a stricter test than the rest of Cubby, and several writers had
their own. The same person was allowed to do something in one place and refused
in another. The refusals protected nothing, because the member could make the
same change in the app.

## Consequences

A connected agent or an API key is as trusted as a sign-in. Treat a leaked API
key like a leaked password, and remove unused ones under Settings.

Account settings, sessions and API keys are offered only to the web app so far,
so no agent tool or API route reaches them yet.
