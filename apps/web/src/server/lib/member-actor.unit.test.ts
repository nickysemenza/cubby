import { buildActorContext } from "@cubby/schemas/context";
import { runEntityId, userId } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { isDirectMember, memberSessionAgent } from "./member-actor";

const member = buildActorContext(userId.parse("synthetic-user"), "web");
const agentId = memberSessionAgent("synthetic-credential");

describe("isDirectMember", () => {
  it.each([
    ["the web app", member],
    ["the native app", { ...member, channel: "api" as const }],
    ["a connected agent", { ...member, channel: "mcp" as const, agentId }],
    ["an API key", { ...member, channel: "api" as const, agentId }],
  ])("treats %s as the member", (_, actor) => {
    expect(isDirectMember(actor)).toBe(true);
  });

  it.each([
    ["the system", { ...member, channel: "system" as const }],
    ["a Cubby agent", { ...member, agentId: "pi:synthetic" }],
    ["the in-app chat agent", { ...member, agentId: "member-pi:synthetic" }],
    [
      "an agent naming another client",
      { ...member, agentId, oauthClientId: "synthetic-other-client" },
    ],
    [
      "a delegated Run",
      { ...member, agentId, runId: runEntityId.parse(crypto.randomUUID()) },
    ],
  ])("never treats %s as the member", (_, actor) => {
    expect(isDirectMember(actor)).toBe(false);
  });
});
