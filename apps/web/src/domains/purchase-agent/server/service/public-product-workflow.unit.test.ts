import publicResearchWorkflow from "cubby/agent-skills/product-enrichment/references/public-research.md?raw";
import { expect, it } from "vite-plus/test";

import { workflowForRun } from "./import-run-workflows";

it("uses the public research strategy for Pi's public Product run", () => {
  const options = { unattended: true, readCode: true };
  const { instructions } = workflowForRun("purchase_repair", "synthetic-run", {
    ...options,
    publicProductResearch: true,
  });
  expect(instructions).toBe(publicResearchWorkflow);
  expect(instructions).toContain("`research_public_product`");
  expect(instructions).toContain("`focus: listing`");
  expect(instructions).toContain("`focus: specifications`");
  expect(instructions).not.toContain("`browser_read`");
  expect(
    workflowForRun("purchase_repair", "synthetic-run", options).instructions,
  ).not.toContain("`research_public_product`");
});
