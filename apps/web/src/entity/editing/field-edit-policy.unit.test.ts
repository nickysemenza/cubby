import type { Entity } from "@cubby/schemas/entity";
import { describe, expect, it } from "vite-plus/test";

import { createEditorTestQueryClient } from "#web/tests/editor-metadata.fixtures.ts";
import { entityMetadata } from "~/entity/metadata";

import {
  allowGroupOnlyReferenceField,
  explicitEditorDetailKeys,
  fieldEditConsequence,
  fieldEditMode,
  inlineEditableDetailKeys,
  isInlineEditableListField,
} from "./field-edit-policy";

const queryClient = createEditorTestQueryClient();

function fieldOf(entity: Entity, key: string) {
  const field = entityMetadata(queryClient, entity).fields.fields.find(
    (candidate) => candidate.key === key,
  );
  if (!field) throw new Error(`${entity}.${key} is not declared`);
  return field;
}

describe("shared field edit policy", () => {
  it("routes simple scalar and single-reference fields inline on list and detail", () => {
    expect(
      fieldEditMode(queryClient, "task", fieldOf("task", "status"), "detail"),
    ).toBe("inline");
    expect(
      fieldEditMode(queryClient, "task", fieldOf("task", "trade"), "list"),
    ).toBe("inline");
    expect(
      fieldEditMode(
        queryClient,
        "product",
        fieldOf("product", "notes"),
        "detail",
      ),
    ).toBe("inline");
    expect(
      fieldEditMode(
        queryClient,
        "expense",
        fieldOf("expense", "spendingCategoryId"),
        "list",
      ),
    ).toBe("inline");
    expect(
      isInlineEditableListField(
        queryClient,
        "expense",
        fieldOf("expense", "notes"),
      ),
    ).toBe(true);
  });

  it("requires explicit save and review for consequential financial and collection fields", () => {
    const consequential: readonly [Entity, string][] = [
      ["expense", "cost"],
      ["expense", "economicRole"],
      ["expense", "purchaseId"],
      ["financialTransaction", "amount"],
      ["financialTransaction", "accountId"],
      ["financialTransaction", "status"],
      ["financialTransaction", "kind"],
      ["purchase", "statedTotal"],
      ["purchase", "vendorId"],
      ["product", "externalIds"],
      ["product", "unitMappings"],
      ["financialAccount", "sourceAliases"],
    ];
    for (const [entity, key] of consequential) {
      const field = fieldOf(entity, key);
      expect(fieldEditConsequence(entity, field)).toBeTruthy();
      expect(isInlineEditableListField(queryClient, entity, field)).toBe(false);
      expect(fieldEditMode(queryClient, entity, field, "detail")).toBe(
        field.display.detail ? "explicit" : "readonly",
      );
    }
  });

  it("partitions detail fields cleanly between inline and explicit row editors", () => {
    const keys = [
      "cost",
      "date",
      "notes",
      "economicRole",
      "spendingCategoryId",
    ];
    expect(inlineEditableDetailKeys(queryClient, "expense", keys)).toEqual([
      "date",
      "notes",
      "spendingCategoryId",
    ]);
    expect(
      explicitEditorDetailKeys(queryClient, "expense", keys, {
        hasDetailOverride: false,
      }),
    ).toEqual(["cost", "economicRole"]);
    expect(
      explicitEditorDetailKeys(queryClient, "expense", keys, {
        hasDetailOverride: true,
      }),
    ).toEqual([]);
  });

  it("keeps read-only and non-CRUD entities out of inline and explicit editing", () => {
    expect(
      fieldEditMode(queryClient, "run", fieldOf("run", "status"), "detail"),
    ).toBe("readonly");
    expect(inlineEditableDetailKeys(queryClient, "run", ["status"])).toEqual(
      [],
    );
  });

  it("shares the category parent group-only allowance without widening regular pickers", () => {
    expect(allowGroupOnlyReferenceField("productCategory", "parentId")).toBe(
      true,
    );
    expect(allowGroupOnlyReferenceField("spendingCategory", "parentId")).toBe(
      true,
    );
    expect(allowGroupOnlyReferenceField("product", "categoryId")).toBe(false);
    expect(allowGroupOnlyReferenceField("expense", "spendingCategoryId")).toBe(
      false,
    );
  });
});
