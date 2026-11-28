import { describe, expect, it } from "vitest";

import { filterWorkspaceDestinations } from "./workspace-navigator";

describe("workspace navigator", () => {
  it("searches the complete destination universe by label and context", () => {
    expect(
      filterWorkspaceDestinations("dev").map(({ item }) => item.to),
    ).toContain("/ai");
  });

  it("finds every hub page by name, including a hub row's first page", () => {
    const found = (query: string) =>
      filterWorkspaceDestinations(query).map(({ item }) => item.to);
    expect(found("agent backlog")).toContain("/work/agent-backlog");
    expect(found("expenses")).toContain("/finance/expenses");
  });

  it("uses the existing quick-action keywords", () => {
    expect(
      filterWorkspaceDestinations("groceries").map(({ item }) => item.to),
    ).toContain("/meals/shopping-list");
  });
});
