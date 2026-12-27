import { describe, expect, it } from "vite-plus/test";
import { buildFieldModelSchemas } from "./field-model-schema";
import { createSchemaPrimitives } from "./primitives";

const { derivedInputSchema } = buildFieldModelSchemas(createSchemaPrimitives());

const parseIssues = (value: unknown) => {
  const result = derivedInputSchema.safeParse(value);
  return {
    success: result.success,
    issues: result.success ? [] : result.error.issues,
  };
};

describe("derivedInputSchema whole-table onInsert validation", () => {
  it("rejects a captured whole-table input missing peers and onInsert with an actionable message", () => {
    const result = parseIssues({
      table: "Vendor",
      match: { id: "id" },
      columns: ["website", "deletedAt"],
      targetWhere: { deletedAt: null },
    });

    expect(result.success).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        path: ["onInsert"],
        message:
          'whole-table input must declare peers: true or onInsert ("none", "all", or { whenSet: [...] })',
      }),
    );
  });

  it("accepts captured whole-table inputs with peers or each onInsert mode", () => {
    const base = {
      table: "Vendor",
      match: { id: "id" },
      columns: ["website", "orderEmailSenders", "deletedAt"],
      targetWhere: { deletedAt: null },
    };

    expect(parseIssues({ ...base, peers: true }).success).toBe(true);
    expect(parseIssues({ ...base, onInsert: "none" }).success).toBe(true);
    expect(parseIssues({ ...base, onInsert: "all" }).success).toBe(true);
    expect(
      parseIssues({
        ...base,
        onInsert: { whenSet: ["website", "orderEmailSenders"] },
      }).success,
    ).toBe(true);
  });

  it("does not require onInsert when capture is false or a path narrows the input", () => {
    expect(
      parseIssues({
        table: "Email",
        match: { id: "id" },
        capture: false,
        targetWhere: { deletedAt: null },
      }).success,
    ).toBe(true);

    expect(
      parseIssues({
        table: "Purchase",
        match: { id: "id" },
        targetWhere: { deletedAt: null },
        path: [
          { table: "EmailPurchaseLink", from: "purchaseId", to: "emailId" },
        ],
      }).success,
    ).toBe(true);
  });

  it("rejects onInsert on non-whole-table inputs and peers inputs", () => {
    const withPeers = parseIssues({
      table: "Vendor",
      match: { id: "id" },
      targetWhere: { deletedAt: null },
      peers: true,
      onInsert: "none",
    });
    expect(withPeers.success).toBe(false);
    expect(withPeers.issues[0]?.message).toContain(
      "onInsert is only valid on a whole-table targetWhere input",
    );

    const withoutTargetWhere = parseIssues({
      table: "Vendor",
      match: { id: "vendorId" },
      onInsert: "none",
    });
    expect(withoutTargetWhere.success).toBe(false);

    const withPath = parseIssues({
      table: "Purchase",
      match: { id: "id" },
      targetWhere: { deletedAt: null },
      path: [{ table: "EmailPurchaseLink", from: "purchaseId", to: "emailId" }],
      onInsert: "none",
    });
    expect(withPath.success).toBe(false);
  });

  it("requires every onInsert.whenSet column to be watched and not excepted", () => {
    const unwatched = parseIssues({
      table: "Vendor",
      match: { id: "id" },
      columns: ["name", "deletedAt"],
      targetWhere: { deletedAt: null },
      onInsert: { whenSet: ["website"] },
    });
    expect(unwatched.success).toBe(false);
    expect(unwatched.issues[0]?.message).toContain(
      'column "website" in onInsert.whenSet must also be listed in columns',
    );

    const excepted = parseIssues({
      table: "Expense",
      match: { id: "id" },
      except: ["productId"],
      targetWhere: { shortcode: "PRJ-HSHD" },
      onInsert: { whenSet: ["productId"] },
    });
    expect(excepted.success).toBe(false);
    expect(excepted.issues[0]?.message).toContain(
      'column "productId" in onInsert.whenSet cannot also be listed in except',
    );

    const openColumns = parseIssues({
      table: "Expense",
      match: { id: "id" },
      targetWhere: { shortcode: "PRJ-HSHD" },
      onInsert: { whenSet: ["productId", "purchaseId"] },
    });
    expect(openColumns.success).toBe(true);

    const emptyWhenSet = parseIssues({
      table: "Vendor",
      match: { id: "id" },
      targetWhere: { deletedAt: null },
      onInsert: { whenSet: [] },
    });
    expect(emptyWhenSet.success).toBe(false);
  });
});
