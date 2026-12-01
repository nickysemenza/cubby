import { describe, expect, it } from "vitest";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { listMcpToolCatalog } from "./server";

describe("household action catalog", () => {
  it("publishes each registered tool and its actions to the coordinator", async () => {
    const member = await listMcpToolCatalog();
    const entry = ({
      name,
      description,
    }: {
      name: string;
      description?: string;
    }) => ({ name, description });
    expect(purchaseAgentToolCatalog().map(entry)).toEqual(
      member.tools.map(entry),
    );
  });
});
