import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { getMaintenanceHistory } from "./maintenance";

describe("getMaintenanceHistory", () => {
  const ctx = withTestDb();

  it("narrows projectIds by projectId when name-search mode is also active", async () => {
    const projectA = await insertWithShortcode(ctx.db, "project", {
      name: "HVAC Maintenance 2026",
    });
    const projectB = await insertWithShortcode(ctx.db, "project", {
      name: "Plumbing Maintenance 2026",
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Replace filter",
      projectId: projectA.id,
      status: "done",
    });
    await insertWithShortcode(ctx.db, "task", {
      name: "Flush heater",
      projectId: projectB.id,
      status: "done",
    });

    const projectAShortcode = parseShortcodeFor("project", projectA.shortcode);
    const result = await getMaintenanceHistory(ctx.db, {
      projectId: projectAShortcode,
      maintenanceProjectSearch: "maintenance",
    });

    expect(result.projectIds).toEqual([projectAShortcode]);
  });
});
