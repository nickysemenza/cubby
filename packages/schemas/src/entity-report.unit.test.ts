import { describe, expect, it } from "vite-plus/test";

import {
  entityReportOut,
  reportBlock,
  reportChecklist,
  type ReportChecklist,
  type ReportChecklistItem,
} from "./entity-report";
import {
  fieldExplanationOutput,
  stagePatchAction,
  stagePatchMode,
  type StagePatchAction,
  type StagePatchMode,
} from "./field-explanation";

const sampleEnvelope = {
  current: {
    assignment: { kind: "inherit" as const },
    controls: {
      kind: "editable" as const,
      reset: {
        kind: "unavailable" as const,
        reason: "already_default" as const,
      },
      canSetNone: true,
      canConfirm: false,
    },
  },
  result: {
    kind: "live" as const,
    decision: {
      outcome: { kind: "value" as const, value: "Pantry" },
      provenance: {
        kind: "inherited" as const,
        source: {
          entityKind: "productCategory" as const,
          entityId: "PCT-4K7M",
          name: "Pantry",
        },
      },
    },
  },
};

describe("reportChecklist and stagePatchAction", () => {
  it("validates a checklist block covering ownership, quality, and draft actions", () => {
    const parsed: ReportChecklist = reportChecklist.parse({
      kind: "checklist",
      title: "Ownership checks",
      summary: "1 of 2 complete",
      items: [
        {
          id: "own-photos",
          label: "Your photos",
          state: "pass",
          stateLabel: "Done",
          tone: "positive",
          detail: "2 own photos",
          value: "2",
          weight: 2,
          tier: "core",
          badge: { label: "Core", tone: "muted" },
          ref: { entity: "product", id: "PRD-4K7M" },
        },
        {
          id: "category",
          label: "Category",
          state: "warning",
          stateLabel: "Missing data",
          detail: "Assign a category or accept inherited default.",
          stagePatch: {
            kind: "stagePatch",
            field: "spendingCategoryId",
            mode: "useInherited",
            label: "Use inherited",
            description: "Stages the inherited category in the open form.",
          },
        },
      ] satisfies ReportChecklistItem[],
    });

    expect(parsed.kind).toBe("checklist");
    expect(parsed.items).toHaveLength(2);
    expect(reportBlock.parse(parsed)).toEqual(parsed);
    expect(entityReportOut.parse({ blocks: [parsed] }).blocks).toHaveLength(1);
  });

  it("supports all stagePatch modes and keeps them distinct from immediate commands", () => {
    const modes: readonly StagePatchAction[] = [
      {
        kind: "stagePatch",
        field: "spendingCategoryId",
        mode: "useInherited",
        label: "Use inherited",
      },
      {
        kind: "stagePatch",
        field: "spendingCategoryId",
        mode: "keepValue",
        label: "Keep current value",
      },
      {
        kind: "stagePatch",
        field: "spendingCategoryId",
        mode: "setNone",
        label: "Set to none",
        destructive: true,
      },
      {
        kind: "stagePatch",
        field: "spendingCategoryId",
        mode: "setValue",
        value: "SPC-4K7M",
        label: "Set to Groceries",
        description: "Stages Groceries until Save.",
      },
    ];

    for (const action of modes) {
      const mode: StagePatchMode = stagePatchMode.parse(action.mode);
      expect(stagePatchAction.parse(action)).toEqual({ ...action, mode });
    }

    expect(
      stagePatchAction.safeParse({
        kind: "reportCommand",
        field: "spendingCategoryId",
        mode: "setNone",
        label: "Wrong kind",
      }).success,
    ).toBe(false);
  });

  it("keeps fieldExplanationOutput backward-compatible while adding blocks and draftActions", () => {
    const legacy = {
      subject: { entityKind: "product" as const, entityId: "PRD-4K7M" },
      field: "spendingCategoryId",
      label: "Spending category",
      envelope: sampleEnvelope,
      evaluatedAt: "2027-01-02T00:00:00Z",
      rule: {
        id: "product.spending-category",
        revision: 1,
        description: "Inherits from product category.",
      },
      sources: [],
      truncated: false,
      actions: [
        {
          kind: "editSource" as const,
          label: "Edit category",
          target: {
            entityKind: "productCategory" as const,
            entityId: "PCT-4K7M",
          },
        },
      ],
    };

    const parsedLegacy = fieldExplanationOutput.parse(legacy);
    expect(parsedLegacy.blocks).toBeUndefined();
    expect(parsedLegacy.draftActions).toBeUndefined();

    const extended = fieldExplanationOutput.parse({
      ...legacy,
      blocks: [
        {
          kind: "checklist",
          title: "Precedence checks",
          items: [
            {
              id: "own",
              label: "Own override",
              state: "pending",
              stateLabel: "Not set",
            },
            {
              id: "category",
              label: "Product category",
              state: "pass",
              stateLabel: "Used",
              value: "Pantry",
            },
          ],
        },
      ],
      draftActions: [
        {
          kind: "stagePatch",
          field: "spendingCategoryId",
          mode: "useInherited",
          label: "Use inherited",
        },
        {
          kind: "stagePatch",
          field: "spendingCategoryId",
          mode: "setNone",
          label: "Set to none",
          destructive: true,
        },
      ],
    });

    expect(extended.blocks).toHaveLength(1);
    expect(extended.draftActions).toHaveLength(2);
    // Installed TestFlight builds still decode `actions` strictly as `editSource`.
    expect(extended.actions).toEqual(legacy.actions);
  });
});
