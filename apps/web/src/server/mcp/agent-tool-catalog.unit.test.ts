import { describe, expect, it } from "vite-plus/test";

import { purchaseAgentToolCatalog } from "./agent-tool-catalog";
import { compileAgentToolCatalog } from "./agent-tool-catalog.compile";

describe("agent tool catalog", () => {
  const compiled = compileAgentToolCatalog();

  it.each([undefined, "mail_import", "photo_inventory"] as const)(
    "serves the compiled %s catalog with the same names, order, descriptions and schemas",
    (purpose) => {
      const reachable = purpose && new Set(compiled.purposes[purpose]);
      expect(purchaseAgentToolCatalog(purpose)).toEqual(
        compiled.tools.filter((tool) => !reachable || reachable.has(tool.name)),
      );
    },
  );
});
