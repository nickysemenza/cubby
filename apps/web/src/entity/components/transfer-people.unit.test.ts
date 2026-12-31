import { clientAppName } from "@cubby/schemas/context";
import { describe, expect, it } from "vite-plus/test";

import { transferPeople } from "./transfer-people";

describe("change row identity", () => {
  it.each([
    ["Avery → Avery", [{ id: null, name: "Avery" }]],
    [
      "Avery → Blake",
      [
        { id: null, name: "Avery" },
        { id: null, name: "Blake" },
      ],
    ],
    ["Monthly rent", []],
  ])("reads the people from %s", (title, people) => {
    expect(transferPeople(title)).toEqual(people);
  });

  it("keeps a delimiter and stable party IDs in structured party fields", () => {
    expect(
      transferPeople("Avery → Label → Blake", {
        fromPartyId: "LPY-4K7M",
        fromPartyName: "Avery → Label",
        toPartyId: "LPY-9X2P",
        toPartyName: "Blake",
      }),
    ).toEqual([
      { id: "LPY-4K7M", name: "Avery → Label" },
      { id: "LPY-9X2P", name: "Blake" },
    ]);
    expect(
      transferPeople(undefined, {
        fromPartyId: "LPY-4K7M",
        fromPartyName: "Avery",
        toPartyId: "LPY-4K7M",
        toPartyName: "Avery",
      }),
    ).toEqual([{ id: "LPY-4K7M", name: "Avery" }]);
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
