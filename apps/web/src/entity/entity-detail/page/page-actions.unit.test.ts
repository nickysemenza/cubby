import { describe, expect, it } from "vite-plus/test";

import { resolvePageActionAllowed } from "./page-actions";

describe("resolvePageActionAllowed", () => {
  it("denies unknown actions by default", () => {
    expect(
      resolvePageActionAllowed({
        action: "totally-unknown-action",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);
  });

  it("checks member permission and server action state for edit and create", () => {
    // No edit permission denies edit and scoped create on an editable entity.
    expect(
      resolvePageActionAllowed({
        action: "edit",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit"],
        onEdit: null,
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);
    expect(
      resolvePageActionAllowed({
        action: "create:product",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit"],
        onEdit: null,
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);

    // Server disabling edit denies edit and scoped create even if callback exists.
    expect(
      resolvePageActionAllowed({
        action: "create:product",
        entity: "productCategory",
        record: {
          id: "CAT-TEST",
          actions: [{ id: "edit", enabled: false, reason: "Read-only" }],
        },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);

    // Entities without browser create capability are denied.
    expect(
      resolvePageActionAllowed({
        action: "create:run",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);

    // Permitted create on an editable record succeeds.
    expect(
      resolvePageActionAllowed({
        action: "create:product",
        entity: "productCategory",
        record: {
          id: "CAT-TEST",
          actions: [{ id: "edit", enabled: true, reason: null }],
        },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(true);
  });

  it("checks registered entity actions and section actions", () => {
    expect(
      resolvePageActionAllowed({
        action: "matchStatement",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: {},
      }),
    ).toBe(false);

    expect(
      resolvePageActionAllowed({
        action: "matchStatement",
        entity: "purchase",
        record: { id: "PUR-TEST" },
        pageActions: ["edit"],
        onEdit: () => {},
        registeredActions: [],
        sectionActions: { matchStatement: (() => null) as never },
      }),
    ).toBe(true);

    expect(
      resolvePageActionAllowed({
        action: "delete",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit", "delete"],
        onEdit: () => {},
        registeredActions: [
          {
            id: "delete",
            verb: "delete",
            availability: () => ({ status: "disabled", reason: "In use" }),
            run: () => {},
          } as never,
        ],
        sectionActions: {},
      }),
    ).toBe(false);

    expect(
      resolvePageActionAllowed({
        action: "delete",
        entity: "productCategory",
        record: { id: "CAT-TEST" },
        pageActions: ["edit", "delete"],
        onEdit: () => {},
        registeredActions: [
          {
            id: "delete",
            verb: "delete",
            availability: () => ({ status: "available" }),
            run: () => {},
          } as never,
        ],
        sectionActions: {},
      }),
    ).toBe(true);
  });
});
