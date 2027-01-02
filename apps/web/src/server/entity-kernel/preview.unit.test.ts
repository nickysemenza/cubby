import type { FieldSuggestionsOut } from "@cubby/schemas/ai";
import { buildActorContext } from "@cubby/schemas/context";
import { suggestApplyPolicy } from "@cubby/schemas/field-suggestion-policy";
import { testUserId } from "@cubby/schemas/testing";
import { fromPartial } from "@total-typescript/shoehorn";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { EntityKernelContext } from "./adapter";
import { previewEntity, type PreviewEntityPorts } from "./preview";

const kernelContext = fromPartial<EntityKernelContext>({
  db: {},
  actorContext: buildActorContext(testUserId("test-user-id"), "mcp"),
});

const mocks = {
  suggestFields: vi.fn<PreviewEntityPorts["suggest"]>(),
  resolveExpense: vi.fn<PreviewEntityPorts["resolveExpense"]>(),
  resolveTask: vi.fn<PreviewEntityPorts["resolveTask"]>(),
};
const ports: PreviewEntityPorts = {
  suggest: mocks.suggestFields,
  applyPolicy: suggestApplyPolicy,
  resolveExpense: mocks.resolveExpense,
  resolveTask: mocks.resolveTask,
};

describe("previewEntity field suggestions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps default-review and undeclared fields out of the proposed create body", async () => {
    mocks.resolveTask.mockResolvedValue({
      trade: {
        mode: "inherit",
        storedValue: null,
        value: null,
        fallbackValue: null,
        sourceEntity: null,
        canReset: false,
      },
    });
    mocks.suggestFields.mockResolvedValue({
      suggestions: {
        trade: {
          value: "electrical",
          label: "Electrical",
          detail: null,
          confidence: "high",
          probability: 0.99,
          reasoning: "Synthetic panel work",
          alternatives: [],
          operation: "set",
          removals: [],
        },
        emoji: {
          value: "🔧",
          label: "🔧",
          detail: null,
          confidence: "high",
          probability: 0.99,
          reasoning: "Synthetic tool identity",
          alternatives: [],
          operation: "set",
          removals: [],
        },
      },
    });

    const taskPreview = await previewEntity(
      kernelContext,
      {
        entity: "task",
        data: { name: "Synthetic panel repair" },
        context: { targets: ["trade"] },
      },
      ports,
    );
    expect(taskPreview.suggestions.trade?.applied).toBe(false);
    expect(taskPreview.proposed.trade).not.toBe("electrical");

    const productPreview = await previewEntity(
      kernelContext,
      {
        entity: "product",
        data: { name: "Synthetic wrench" },
        context: { targets: ["emoji"] },
      },
      ports,
    );
    expect(productPreview.suggestions.emoji?.applied).toBe(false);
    expect(productPreview.proposed.emoji).not.toBe("🔧");
  });

  // Preview and persisted automatic fill must agree with the public high-confidence boundary.
  it.each([0.849, 0.85, 0.88])(
    "fills an empty preview field only at the automatic threshold (%s)",
    async (probability) => {
      mocks.suggestFields.mockResolvedValue({
        suggestions: {
          emoji: {
            value: "🔧",
            label: "🔧",
            detail: null,
            confidence: "high",
            probability,
            reasoning: "Synthetic tool identity",
            alternatives: [],
            operation: "set",
            removals: [],
          },
        },
      });
      const result = await previewEntity(
        kernelContext,
        {
          entity: "product",
          data: { name: "Synthetic wrench" },
          context: { targets: ["emoji"] },
        },
        { ...ports, applyPolicy: () => "auto" },
      );
      expect(result.suggestions.emoji?.applied).toBe(probability >= 0.85);
    },
  );

  // Creating from a preview must not bypass a field's mandatory member review.
  it("keeps high-confidence account suggestions out of the proposed create body", async () => {
    const choice = (value: string) => ({
      value,
      label: value,
      detail: null,
      confidence: "high" as const,
      probability: 0.99,
      reasoning: "Explicit synthetic evidence",
      alternatives: [],
      operation: "set" as const,
      removals: [],
    });
    mocks.suggestFields.mockResolvedValue({
      suggestions: {
        providerVendorId: choice("VEN-4K7M"),
        network: choice("visa"),
        primaryCardholderId: choice("LPY-4K7M"),
      },
    });
    const result = await previewEntity(
      kernelContext,
      {
        entity: "financialAccount",
        data: {
          name: "Example Rewards",
          identity: { kind: "credit_card", network: null },
        },
        context: {
          targets: ["providerVendorId", "network", "primaryCardholderId"],
        },
      },
      ports,
    );
    expect(result.suggestions).toMatchObject({
      providerVendorId: { applied: false },
      network: { applied: false },
      primaryCardholderId: { applied: false },
    });
    expect(result.proposed.providerVendorId).not.toBe("VEN-4K7M");
    expect(result.proposed.network).not.toBe("visa");
    expect(result.proposed.primaryCardholderId).not.toBe("LPY-4K7M");
  });

  // A Vendor's item-line expectation can read blank while its order evidence
  // supplies a value, so a confident proposal stays a review proposal.
  it("keeps a high-confidence Vendor item-line suggestion out of the proposed body", async () => {
    mocks.suggestFields.mockResolvedValue({
      suggestions: {
        itemizationExpectation: {
          value: "required",
          label: "Expected",
          detail: null,
          confidence: "high",
          probability: 0.99,
          reasoning: "Synthetic online order history",
          alternatives: [],
          operation: "set",
          removals: [],
        },
      },
    });
    const result = await previewEntity(
      kernelContext,
      {
        entity: "vendor",
        data: {
          name: "Synthetic online shop",
          orderEvidence: "online_account",
        },
        context: { targets: ["itemizationExpectation"] },
      },
      ports,
    );
    expect(result.suggestions.itemizationExpectation?.applied).toBe(false);
    expect(result.proposed.itemizationExpectation ?? null).toBeNull();
  });

  it("keeps an unresolved receipt role pending before project suggestions", async () => {
    mocks.resolveExpense.mockResolvedValue({});
    mocks.suggestFields.mockResolvedValue({ suggestions: {} });
    await previewEntity(
      kernelContext,
      {
        entity: "expense",
        data: { name: "Sales tax", lineKind: "auto" },
        context: { suggest: true, targets: ["projectId"] },
      },
      ports,
    );
    expect(mocks.resolveExpense).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ lineKind: "unclassified" }),
    );
    expect(mocks.suggestFields).not.toHaveBeenCalled();
  });

  it("lets a completed Product discard through without suggesting a trade", async () => {
    mocks.resolveExpense.mockResolvedValue({
      trade: {
        mode: "none",
        storedValue: null,
        value: null,
        fallbackValue: null,
        sourceEntity: null,
        canReset: false,
      },
    });
    const data = {
      name: "Synthetic jacket donation",
      productId: "PRD-4K7M",
      productQuantity: -0.5,
      cost: 0,
      costType: "tools",
      date: "2026-06-03",
    };
    const preview = (
      fields: Record<string, string | number | boolean | null>,
      suggest: boolean,
    ) =>
      previewEntity(
        kernelContext,
        {
          entity: "expense",
          data: { ...data, ...fields },
          context: { suggest, targets: ["trade"] },
        },
        ports,
      );

    expect(await preview({}, true)).toMatchObject({
      canCommit: true,
      proposed: { lineKind: "principal", trade: null },
      suggestions: {},
    });
    expect(mocks.suggestFields).not.toHaveBeenCalled();
    const changes: Record<string, string | number | boolean | null>[] = [
      { cost: null },
      { productQuantity: null },
      { future: true },
    ];
    for (const change of changes) {
      expect(await preview(change, false)).toMatchObject({
        canCommit: false,
        errors: [{ path: ["trade"] }],
      });
    }
  });

  it.each([false, true])(
    "settles the inferred suggestion before returning (provided batch fails: %s)",
    async (providedFails) => {
      const suggestedStarted = Promise.withResolvers<void>();
      const releaseSuggested = Promise.withResolvers<void>();
      const fieldResolutions = {
        projectId: {
          mode: "none" as const,
          storedValue: null,
          value: null,
          fallbackValue: "PRJ-PARENT",
          sourceEntity: null,
          canReset: true,
        },
        trade: {
          mode: "inherit" as const,
          storedValue: null,
          value: null,
          fallbackValue: null,
          sourceEntity: null,
          canReset: false,
        },
      };
      mocks.resolveTask.mockImplementation(async (_db, draft) => {
        return draft.trade
          ? {
              ...fieldResolutions,
              trade: {
                ...fieldResolutions.trade,
                mode: "explicit" as const,
                storedValue: draft.trade,
                value: draft.trade,
                source: "Task override",
              },
            }
          : fieldResolutions;
      });
      const capturedBases: Record<string, unknown>[] = [];
      mocks.suggestFields.mockImplementation(async (_db, _runId, input) => {
        capturedBases.push(input.basis);
        if (input.basisMode === "suggested") {
          suggestedStarted.resolve();
          await releaseSuggested.promise;
        } else if (providedFails) {
          throw new Error("synthetic provider failure");
        }
        const suggestions: FieldSuggestionsOut["suggestions"] =
          input.basisMode === "suggested"
            ? {
                trade: {
                  value: "electrical",
                  label: "Electrical",
                  detail: null,
                  confidence: "high" as const,
                  probability: 0.95,
                  reasoning: "Panel work",
                  alternatives: [],
                  operation: "set" as const,
                  removals: [],
                },
              }
            : {
                projectId: {
                  value: "PRJ-OTHER",
                  label: "Other project",
                  detail: null,
                  confidence: "high" as const,
                  probability: 0.95,
                  reasoning: "Possible alternative",
                  alternatives: [],
                  operation: "set" as const,
                  removals: [],
                },
              };
        return { suggestions };
      });

      const pendingResult = previewEntity(
        kernelContext,
        {
          entity: "task",
          data: {
            name: "Replace electrical panel",
            projectId: null,
            projectMode: "explicit",
          },
          context: { targets: ["projectId", "trade"] },
        },
        { ...ports, applyPolicy: () => "auto" },
      );
      await suggestedStarted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseSuggested.resolve();
      const result = await pendingResult;

      expect(mocks.suggestFields).toHaveBeenCalledTimes(2);
      expect(capturedBases).toHaveLength(2);
      for (const basis of capturedBases) {
        expect(basis).toMatchObject({
          parentTaskId: null,
          projectId: null,
          projectMode: "explicit",
          trade: null,
        });
        expect(basis.__resolutionContext).toBeUndefined();
      }
      expect(
        mocks.suggestFields.mock.calls.map(([, , input]) => input),
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            basisMode: "suggested",
            targets: ["trade"],
          }),
          expect.objectContaining({
            basisMode: "provided",
            targets: ["projectId"],
          }),
        ]),
      );
      expect(result.proposed.trade).toBe("electrical");
      expect(result.proposed.projectId).toBeNull();
      expect(result.suggestions.trade?.applied).toBe(true);
      expect(
        providedFails
          ? result.suggestions.projectId
          : result.suggestions.projectId?.applied,
      ).toBe(providedFails ? undefined : false);
      expect(
        result.warnings.includes(
          "Suggestions were unavailable: synthetic provider failure",
        ),
      ).toBe(providedFails);
      expect(result.canCommit).toBe(true);
    },
  );

  it("cannot commit a task preview with no effective trade", async () => {
    mocks.resolveTask.mockResolvedValue({
      trade: {
        mode: "inherit",
        storedValue: null,
        value: null,
        fallbackValue: null,
        sourceEntity: null,
        canReset: false,
      },
    });
    mocks.suggestFields.mockResolvedValue({ suggestions: { trade: null } });

    const result = await previewEntity(
      kernelContext,
      {
        entity: "task",
        data: { name: "Inspect unknown work" },
        context: { targets: ["trade"] },
      },
      ports,
    );

    expect(result.canCommit).toBe(false);
    expect(result.errors).toContainEqual({
      path: ["trade"],
      message:
        "No effective trade is available from this record or its inheritance sources.",
    });
  });

  it("never auto-applies a high-confidence tag-prune (remove) suggestion", async () => {
    mocks.resolveExpense.mockResolvedValue({});
    mocks.resolveTask.mockResolvedValue({});
    mocks.suggestFields.mockResolvedValue({
      suggestions: {
        tags: {
          value: "jacquemus",
          label: "Remove jacquemus",
          detail: "restates brandName",
          confidence: "high" as const,
          probability: 1,
          reasoning: "",
          alternatives: [],
          operation: "remove" as const,
          removals: [
            {
              value: "jacquemus",
              probability: 1,
              reason: "restates brandName",
            },
          ],
        },
      },
    });

    const result = await previewEntity(
      kernelContext,
      {
        entity: "product",
        data: { name: "Widget" },
        context: { targets: ["tags"] },
      },
      ports,
    );

    // `tags` has no explicit value and no inheritance resolution, so this
    // target runs in "suggested" mode — the one basisMode that auto-applies
    // a plain `set` suggestion at high confidence. A `remove` suggestion must
    // stay excluded from that regardless: its `value` is a joined removal
    // string, never a valid replacement for the field.
    expect(mocks.suggestFields.mock.calls[0]?.[2]).toMatchObject({
      basisMode: "suggested",
      targets: ["tags"],
    });
    expect(result.suggestions.tags?.applied).toBe(false);
    expect(result.proposed.tags).not.toBe("jacquemus");

    // Directly exercise preview's `operation !== "remove"` auto-apply guard on
    // an eligible auto field with paired set/remove suggestions.
    mocks.resolveTask.mockResolvedValue({
      trade: {
        mode: "inherit",
        storedValue: null,
        value: null,
        fallbackValue: null,
        sourceEntity: null,
        canReset: false,
      },
    });
    const baseTradeSuggestion = {
      value: "electrical",
      label: "Electrical",
      detail: null,
      confidence: "high" as const,
      probability: 0.99,
      reasoning: "Panel work",
      alternatives: [],
      removals: [],
    };
    mocks.suggestFields.mockResolvedValueOnce({
      suggestions: {
        trade: { ...baseTradeSuggestion, operation: "set" as const },
      },
    });
    const autoSet = await previewEntity(
      kernelContext,
      {
        entity: "task",
        data: { name: "Replace electrical panel" },
        context: { targets: ["trade"] },
      },
      { ...ports, applyPolicy: () => "auto" },
    );
    expect(autoSet.suggestions.trade?.applied).toBe(true);
    expect(autoSet.proposed.trade).toBe("electrical");

    mocks.suggestFields.mockResolvedValueOnce({
      suggestions: {
        trade: { ...baseTradeSuggestion, operation: "remove" as const },
      },
    });
    const autoRemove = await previewEntity(
      kernelContext,
      {
        entity: "task",
        data: { name: "Replace electrical panel" },
        context: { targets: ["trade"] },
      },
      { ...ports, applyPolicy: () => "auto" },
    );
    expect(autoRemove.suggestions.trade?.applied).toBe(false);
    expect(autoRemove.proposed.trade).toBeNull();
  });

  it("does not emit a seed-override warning when an explicit object/array equals its contextual seed", async () => {
    const result = await previewEntity(
      kernelContext,
      {
        entity: "financialAccount",
        data: {
          name: "Synthetic Card",
          identity: { network: "visa", kind: "credit_card" },
          sourceAliases: ["card-a", "card-b"],
        },
        context: {
          suggest: false,
          seeds: {
            identity: { kind: "credit_card", network: "visa" },
            sourceAliases: ["card-a", "card-b"],
          },
        },
      },
      ports,
    );
    expect(result.warnings).toEqual([]);
  });
});
