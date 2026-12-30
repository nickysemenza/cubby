import { clientAppName } from "@cubby/schemas/context";
import { describe, expect, it } from "vite-plus/test";

import { transferPeople } from "./transfer-people";

describe("change row identity", () => {
  it.each([
    ["Avery → Avery", ["Avery"]],
    ["Avery → Blake", ["Avery", "Blake"]],
    ["Monthly rent", []],
  ])("reads the people from %s", (title, people) => {
    expect(transferPeople(title)).toEqual(people);
  });

  it("keeps a delimiter in a structured party name", () => {
    expect(
      transferPeople("Avery → Label → Blake", {
        fromPartyName: "Avery → Label",
        toPartyName: "Blake",
      }),
    ).toEqual(["Avery → Label", "Blake"]);
    expect(
      transferPeople(undefined, {
        fromPartyName: "Avery",
        toPartyName: "Avery",
      }),
    ).toEqual(["Avery"]);
  });

  it.each([
    ["claude-code/2.1.358", "Claude Code"],
    ["codex-mcp-client/0.4", "Codex"],
    ["synthetic-client/v1.0", "synthetic-client"],
    ["Cubby Web", "Cubby Web"],
  ])("names the app behind %s", (reported, name) => {
    expect(clientAppName(reported)).toBe(name);
  });
});
