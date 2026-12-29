import { fieldSuggestionsOut } from "@cubby/schemas/ai";
import type {
  FieldSuggestionsInput,
  FieldSuggestionsOut,
} from "@cubby/schemas/ai";
import { parseEntityId, runEntityId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import {
  CHAT_CLASSIFIER_MODEL,
  DECISION_MODEL,
  EXTRACTION_ESCALATION_MODEL,
  EXTRACTION_MODEL,
  VISION_DECISION_MODEL,
} from "@cubby/schemas/values/ai/models";
import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { aiContract } from "~/domains/ai/ai.contract";
import type { DecisionPort } from "~/server/ai/decision-model";
import { decisionInputFitsContext } from "~/server/ai/decision-request-batch";
import { gatewayEgressInput } from "~/server/ai/gateway-egress-contract";
import { buildChoiceInput } from "~/server/ai/policy/decision-choice";
import { FIELD_SUGGESTION_FEATURE } from "~/server/ai/policy/features";
import { fieldDecisionRows } from "~/server/ai/policy/field-decisions";
import { decideField } from "~/server/ai/policy/field-rules";
import {
  FIELD_SUGGEST_DECISIONS,
  type RawBasis,
} from "~/server/ai/policy/field-suggest";
import { runProduce } from "~/server/ai/produce-ledger";
import * as usageModule from "~/server/ai/usage";
import * as cfEnv from "~/server/cf-env";
import type { Database } from "~/server/db";

import {
  draftSuggestionResolvers,
  resolveFieldSuggestionDraft,
} from "./draft-policy";
import type {
  ArrayPruneSuggestSpec,
  FieldSuggestSpec,
  ReferenceSuggestSpec,
} from "./registry";
import { FIELD_SUGGEST_REGISTRY } from "./registry";
import {
  fieldAnswerHash,
  fieldPredictionHash,
  fieldPredictionModels,
} from "./repo/field-answer";
import { suggestFields } from "./suggest";

const fakeDb = {} as Database;
const fixtureRunId = runEntityId.parse("00000000-0000-4000-8000-000000000001");

type DecisionInput = Parameters<DecisionPort>[0];

/**
 * A fake `DecisionPort` that picks whichever criterion's rendered label contains
 * the first matching needle, and fills every other criterion's probability
 * so `validateProbabilities` (`decision-model.ts`) accepts the response. Generic over
 * both enum and reference/text choices — every spec renders its own criteria
 * labels, so the port only needs to recognize distinctive substrings.
 */
function decisionPortPicking(...needles: string[]) {
  return vi.fn(async (input: DecisionInput) => {
    const entries = Object.entries(input.questions.selection.criteria);
    const needle = needles.find((n) =>
      entries.some(([, label]) => label.includes(n)),
    );
    const match = needle
      ? entries.find(([, label]) => label.includes(needle))
      : undefined;
    const [choiceKey] = match ?? entries[0]!;
    const rest = entries.filter(([key]) => key !== choiceKey);
    const winnerProbability = 0.9;
    const each = rest.length > 0 ? (1 - winnerProbability) / rest.length : 0;
    const probabilities = Object.fromEntries([
      [choiceKey, winnerProbability],
      ...rest.map(([key]) => [key, each] as const),
    ]);
    return {
      answers: {
        selection: {
          type: "choice" as const,
          choice: choiceKey,
          confidence: winnerProbability,
          probabilities,
        },
      },
    };
  });
}

/** A fake `DecisionPort` pinned to one choice index and probability — for prune
 * cases where the test cares about the exact threshold boundary, unlike
 * `decisionPortPicking`'s fixed 0.9 winner. */
function decisionPortAt(
  choiceIndex: number,
  probability: number,
): DecisionPort {
  return vi.fn(async (input: DecisionInput) => {
    const entries = Object.entries(input.questions.selection.criteria);
    const [choiceKey] = entries[choiceIndex]!;
    const rest = entries.filter(([key]) => key !== choiceKey);
    const each = rest.length > 0 ? (1 - probability) / rest.length : 0;
    const probabilities = Object.fromEntries([
      [choiceKey, probability],
      ...rest.map(([key]) => [key, each] as const),
    ]);
    return {
      answers: {
        selection: {
          type: "choice" as const,
          choice: choiceKey,
          confidence: probability,
          probabilities,
        },
      },
    };
  });
}

/** A fake `DecisionPort` that always answers `none`, at the given per-key
 * probabilities — for asserting an `evaluated/none` outcome's probability
 * and ranked alternatives independent of `decisionPortPicking`'s fixed winner. */
function decisionPortNone(probabilities: Record<string, number>): DecisionPort {
  return vi.fn(async () => ({
    answers: {
      selection: {
        type: "choice" as const,
        choice: "none",
        confidence: probabilities.none ?? 0,
        probabilities,
      },
    },
  }));
}

/** A fake `DecisionPort` for `resolvePruneTarget`'s per-tag calls: answers each
 * survivor's binary "redundant"/"genuine" choice by matching the tag's
 * value against `input.state` (the rendered subject), so a multi-survivor
 * test can pin a different answer per tag. */
function decisionPortForTags(
  responses: Record<string, { choiceIndex: number; probability: number }>,
): DecisionPort {
  return vi.fn(async (input: DecisionInput) => {
    const tag = Object.keys(responses).find((t) => input.state.includes(t));
    if (!tag) throw new Error(`No fake response for state: ${input.state}`);
    const { choiceIndex, probability } = responses[tag]!;
    const entries = Object.entries(input.questions.selection.criteria);
    const [choiceKey] = entries[choiceIndex]!;
    const rest = entries.filter(([key]) => key !== choiceKey);
    const each = rest.length > 0 ? (1 - probability) / rest.length : 0;
    const probabilities = Object.fromEntries([
      [choiceKey, probability],
      ...rest.map(([key]) => [key, each] as const),
    ]);
    return {
      answers: {
        selection: {
          type: "choice" as const,
          choice: choiceKey,
          confidence: probability,
          probabilities,
        },
      },
    };
  });
}

const tagsArraySchema = z.array(z.string());

function rawTagsArray(raw: RawBasis): readonly string[] {
  const value = raw.tags;
  if (!value) return [];
  // SAFETY: parsed and shape-checked by `tagsArraySchema` immediately below —
  // an invalid/absent basis value reads as "no tags", not a thrown error.
  const parsed: unknown = JSON.parse(value);
  const result = tagsArraySchema.safeParse(parsed);
  return result.success ? result.data : [];
}

/** Test double for `product.tags`'s `ArrayPruneSuggestSpec`: `deterministic`
 * is caller-supplied (defaults to "nothing is redundant"), so each test only
 * varies what it needs. Never touches `db` — the real entry's `categoryId`
 * lookup only fires when the test basis supplies one. */
function fakeTagPruneSpec(
  deterministic: ArrayPruneSuggestSpec["deterministic"] = async () => [],
): ArrayPruneSuggestSpec {
  return {
    kind: "prune",
    rules:
      "Decide whether the candidate tag restates the subject or is a genuine compatibility token.",
    arrayKey: "tags",
    maxDecisionCandidates: 8,
    candidates: (_basis, raw) => rawTagsArray(raw),
    deterministic,
    subject: (_basis, value) => `Candidate tag: "${value}"`,
  } satisfies ArrayPruneSuggestSpec;
}

interface FakeProject {
  id: string;
  name: string;
}

const FAKE_PROJECTS: FakeProject[] = [
  { id: "PRJ-AAAA", name: "Kitchen Remodel" },
  { id: "PRJ-BBBB", name: "Deck Build" },
];

/** Roster-backed test double for a reference target, so `it.each` below
 * never has to stand up a database — the seam `ports.registry` exists for. */
function fakeProjectSpec(
  roster: readonly FakeProject[] = FAKE_PROJECTS,
): FieldSuggestSpec {
  return {
    kind: "reference",
    entity: "project",
    rules: "Pick the one matching project, or none if it isn't tied to one.",
    maxCandidates: 10,
    roster: async () => roster,
    idOf: (c) => c.id,
    labelOf: (c) => c.name,
    detailOf: () => null,
    renderLine: (c) => `${c.id} | ${c.name}`,
    subject: (basis) =>
      Object.entries(basis)
        .filter((entry): entry is [string, string] => entry[1] !== null)
        .map(([key, value]) => `${key}: "${value}"`)
        .join("\n"),
  } satisfies ReferenceSuggestSpec<FakeProject>;
}

interface TableCase {
  name: string;
  entity: FieldSuggestionsInput["entity"];
  targets: string[];
  basis: Record<string, string | null>;
  decisionPort: DecisionPort;
  registry?: Partial<Record<string, FieldSuggestSpec>>;
  assert: (out: FieldSuggestionsOut, decisionPort: DecisionPort) => void;
}

describe("suggestFields", () => {
  it("retains semantic unavailability on the outcome while using lexical candidates", async () => {
    const spec = fakeProjectSpec();
    if (spec.kind !== "reference") throw new Error("Expected reference spec");
    const semanticUnavailable = {
      status: "unavailable",
      reason: "rate_limited",
      detail: "Synthetic upstream response",
    } as const;
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "task",
        targets: ["projectId"],
        basisMode: "provided",
        basis: { name: "Synthetic shelf" },
      },
      {
        decisionPort: decisionPortPicking("Kitchen Remodel"),
        registry: {
          "task.projectId": {
            ...spec,
            roster: async () => ({
              candidates: FAKE_PROJECTS,
              semanticUnavailable,
            }),
          },
        },
      },
    );
    expect(
      fieldSuggestionsOut.parse(out).outcomes?.projectId?.semanticUnavailable,
    ).toEqual(semanticUnavailable);
    expect(out.suggestions.projectId?.value).toBe("PRJ-AAAA");
  });
  it("lets the model decline a network with no explicit evidence while retaining the full enum", async () => {
    const decisionPort = decisionPortNone({
      none: 0.9,
      c0: 0.02,
      c1: 0.02,
      c2: 0.02,
      c3: 0.02,
      c4: 0.02,
    });
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "financialAccount",
        targets: ["network"],
        basisMode: "provided",
        basis: {
          name: "Synthetic Platinum",
          identity: '{"kind":"credit_card","network":null}',
        },
      },
      { decisionPort },
    );
    expect(decisionPort).toHaveBeenCalledOnce();
    const request = vi.mocked(decisionPort).mock.calls[0]![0];
    expect(Object.keys(request.questions.selection.criteria)).toHaveLength(6);
    expect(out.suggestions.network).toBeNull();
    expect(out.outcomes?.network).toMatchObject({
      kind: "evaluated",
      answer: "none",
    });
  });
  it("fails only the target the model answers off the roster", async () => {
    const decisionPort = decisionPortNone({ c99: 1 });
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "financialAccount",
        targets: ["network"],
        basisMode: "provided",
        basis: {
          name: "Synthetic Platinum",
          identity: '{"kind":"credit_card","network":null}',
        },
      },
      { decisionPort },
    );
    expect(decisionPort).toHaveBeenCalledTimes(2);
    expect(out.suggestions.network).toBeNull();
    expect(fieldSuggestionsOut.parse(out).outcomes?.network).toEqual({
      kind: "failed",
      reason: "invalid_choice",
    });
  });
  it("lets an ambiguous Location decline without suggesting a replacement type", async () => {
    const decisionPort = decisionPortPicking("No listed choice");
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "location",
        targets: ["type"],
        basis: { name: "17", type: "shelf" },
      },
      { decisionPort },
    );
    expect(
      decisionPort.mock.calls[0]?.[0].questions.selection.criteria,
    ).toHaveProperty("none");
    expect(out.suggestions.type).toBeNull();
    expect(out.outcomes?.type).toMatchObject({
      kind: "evaluated",
      answer: "none",
      probability: 0.9,
    });
  });
  const cases: TableCase[] = [
    {
      name: "a prune target's decision survivor below the 0.85 include floor is excluded",
      entity: "product",
      targets: ["tags"],
      basis: { brandName: "Acme", tags: JSON.stringify(["battery"]) },
      decisionPort: decisionPortAt(0, 0.6),
      registry: { "product.tags": fakeTagPruneSpec() },
      assert: (out, decisionPort) => {
        expect(out.suggestions.tags).toBeNull();
        expect(decisionPort).toHaveBeenCalledTimes(1);
      },
    },
    {
      // (e) every survivor judged genuine: the min P(genuine) and the
      // survivors ranked by P(redundant), read off the decision model's distribution rather
      // than derived as `1 - p`.
      name: "a prune target where every survivor is judged genuine reports evaluated/none with the min P(genuine) and ranked P(redundant)",
      entity: "product",
      targets: ["tags"],
      basis: {
        brandName: "Acme",
        tags: JSON.stringify(["battery", "waterproof"]),
      },
      decisionPort: decisionPortForTags({
        battery: { choiceIndex: 1, probability: 0.75 },
        waterproof: { choiceIndex: 1, probability: 0.5 },
      }),
      registry: { "product.tags": fakeTagPruneSpec() },
      assert: (out) => {
        expect(out.suggestions.tags).toBeNull();
        expect(out.outcomes?.tags).toEqual({
          kind: "evaluated",
          answer: "none",
          confidence: "low",
          probability: 0.5,
          alternatives: [
            {
              value: "waterproof",
              label: "waterproof",
              detail: null,
              probability: 0.5,
            },
            {
              value: "battery",
              label: "battery",
              detail: null,
              probability: 0.25,
            },
          ],
        });
      },
    },
  ];

  it.each(cases)(
    "$name",
    async ({ entity, targets, basis, decisionPort, registry, assert }) => {
      const out = await suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        { entity, targets, basis, basisMode: "suggested" },
        { decisionPort, registry },
      );
      assert(out, decisionPort);
    },
  );

  it.each(["provided", "suggested"] as const)(
    "runs independent fields concurrently in %s mode",
    async (basisMode) => {
      const release: Array<() => void> = [];
      const pick = decisionPortPicking();
      const decisionPort: DecisionPort = async (input) => {
        await new Promise<void>((resolve) => {
          release.push(resolve);
        });
        return pick(input);
      };
      const result = suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          entity: "meal",
          targets: ["mealType", "mealKind"],
          basis: { name: "evening meal" },
          basisMode,
        },
        { decisionPort },
      );
      await vi.waitFor(() => expect(release).toHaveLength(2));
      release.forEach((resolve) => resolve());
      expect(Object.keys((await result).suggestions)).toHaveLength(2);
    },
  );

  it("does not turn an unaccepted project proposal into trade evidence", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel", "electrical:");
    const labels = vi.fn(async () => new Map<string, string>());
    await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "expense",
        targets: ["projectId", "trade"],
        basis: {
          name: "panel upgrade",
          lineKind: "principal",
          projectId: null,
        },
        basisMode: "provided",
      },
      {
        decisionPort,
        resolveLabels: labels,
        registry: { "expense.projectId": fakeProjectSpec() },
      },
    );
    const trade = decisionPort.mock.calls.find(([input]) =>
      Object.values(input.questions.selection.criteria).some((label) =>
        label.startsWith("electrical:"),
      ),
    );
    expect(trade?.[0].state).not.toContain("Kitchen Remodel");
    expect(labels.mock.calls.flat()).not.toContain("PRJ-AAAA");
  });

  it("ranks locally by alias but fits a large taxonomy using complete paths", async () => {
    const spec = FIELD_SUGGEST_REGISTRY["product.categoryId"];
    const parent = {
      id: testShortcode("productCategory", "CAT-2ABC"),
      name: "Workshop",
    };
    const id = testShortcode("productCategory", "CAT-3ABC");
    const options = Array.from({ length: 240 }, (_, index) => {
      const name = "Supply " + index;
      return {
        id,
        name,
        path: [parent, { id, name }],
        ancestorIds: [parent.id],
        aliases: index === 239 ? ["Spanner"] : [],
        description: "Extended vocabulary. ".repeat(10),
        feature: null,
        groupOnly: false,
      };
    });
    const roster = await spec.roster(
      fakeDb,
      { name: "Spanner" },
      {},
      async () => options,
    );
    const choices = roster.map(spec.renderLine);
    expect(choices).toHaveLength(options.length);
    expect(choices[0]).toBe("Workshop > Supply 239");
    expect(
      decisionInputFitsContext(
        buildChoiceInput({ subject: "Spanner", choices, rules: spec.rules }),
      ),
    ).toBe(true);
  });

  it("requires a signal and includes retained image evidence in product prompts", async () => {
    const decisionPort = decisionPortPicking("Synthetic Apparel");
    const spec: ReferenceSuggestSpec<{ id: string; name: string }> = {
      kind: "reference",
      entity: "productCategory",
      rules: "Pick the one classification.",
      maxCandidates: 10,
      roster: async () => [{ id: "CAT-AAAA", name: "Synthetic Apparel" }],
      idOf: (c) => c.id,
      labelOf: (c) => c.name,
      renderLine: (c) => c.name,
      subject: FIELD_SUGGEST_REGISTRY["product.categoryId"].subject,
    };

    const noImages = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "product",
        targets: ["categoryId"],
        basisMode: "provided",
        basis: {
          classificationEvidence: "",
        },
      },
      { decisionPort, registry: { "product.categoryId": spec } },
    );
    expect(noImages.suggestions.categoryId).toBeNull();
    expect(noImages.outcomes?.categoryId).toEqual({
      kind: "skipped",
      reason: "no_signal",
    });
    expect(decisionPort).not.toHaveBeenCalled();

    const withImage = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "product",
        targets: ["categoryId"],
        basisMode: "provided",
        basis: {
          name: "Synthetic shell",
          classificationEvidence:
            "item: blue jacket ".repeat(480) +
            "item: Synthetic waterproof jacket",
        },
      },
      { decisionPort, registry: { "product.categoryId": spec } },
    );
    expect(withImage.suggestions.categoryId?.value).toBe("CAT-AAAA");
    const state = vi.mocked(decisionPort).mock.calls[0]?.[0].state ?? "";
    expect(state).not.toContain("Taxonomy basis:");
    expect(state).toContain("item: Synthetic waterproof jacket");
  });

  it("never suggests a child category's feature", async () => {
    // Regression: every new child category showed a "Suggested food"
    // sparkle. It already inherits its root's binding, and applying the
    // suggestion would violate `ProductCategory_feature_live_unique`.
    const parentId = testShortcode("productCategory", "CAT-2ABC");
    const decisionPort = decisionPortPicking("food:");
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "productCategory",
        targets: ["feature"],
        basis: { name: "Produce", parentId },
        basisMode: "suggested",
      },
      {
        decisionPort,
        resolveLabels: async () => new Map([[parentId, "Food"]]),
      },
    );
    expect(out.suggestions.feature).toBeNull();
    expect(out.outcomes?.feature).toEqual({
      kind: "skipped",
      reason: "no_candidates",
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("preserves a model's leaf pick and confidence when its branch has more probability", async () => {
    interface Node {
      id: string;
      name: string;
      parent: string | null;
    }
    const tree: Node[] = [
      { id: "CAT-AAAA", name: "Food", parent: null },
      { id: "CAT-BBBB", name: "Prepared", parent: "CAT-AAAA" },
      { id: "CAT-CCCC", name: "Snacks", parent: "CAT-AAAA" },
      { id: "CAT-DDDD", name: "Household", parent: null },
    ];
    const spec: ReferenceSuggestSpec<Node> = {
      kind: "reference",
      entity: "productCategory",
      rules: "Pick the one classification.",
      maxCandidates: 10,
      roster: async () => tree,
      idOf: (c) => c.id,
      labelOf: (c) => c.name,
      renderLine: (c) => `${c.id} | ${c.name}`,
      subject: (basis) => String(basis.name),
      parentIdOf: (c) => c.parent,
    };
    // Order follows the roster: Food, Prepared, Snacks, Household.
    const decisionPort: DecisionPort = vi.fn(async () => ({
      answers: {
        selection: {
          type: "choice" as const,
          choice: "c1",
          confidence: 0.7,
          probabilities: { c0: 0.1, c1: 0.7, c2: 0.08, c3: 0.1, none: 0.02 },
        },
      },
    }));
    const out = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "product",
        targets: ["categoryId"],
        basis: { name: "frozen dumplings" },
        basisMode: "suggested",
      },
      { decisionPort, registry: { "product.categoryId": spec } },
    );
    expect(out.suggestions.categoryId).toMatchObject({
      value: "CAT-BBBB",
      label: "Prepared",
      confidence: "medium",
    });
    expect(out.suggestions.categoryId?.probability).toBeCloseTo(0.7);
  });

  it.each([
    {
      name: "a directly selected parent",
      choiceIndex: 0,
      probabilities: [0.9, 0.02, 0.03, 0.03, 0.02],
    },
  ])(
    "does not propose an ancestor of the current category for $name",
    async ({ choiceIndex, probabilities }) => {
      interface Node {
        id: string;
        name: string;
        parent: string | null;
      }
      const tree: Node[] = [
        { id: "CAT-AAAA", name: "Food", parent: null },
        { id: "CAT-BBBB", name: "Prepared", parent: "CAT-AAAA" },
        { id: "CAT-CCCC", name: "Snacks", parent: "CAT-AAAA" },
        { id: "CAT-DDDD", name: "Household", parent: null },
      ];
      const spec: ReferenceSuggestSpec<Node> = {
        kind: "reference",
        entity: "productCategory",
        rules: "Pick the one classification.",
        maxCandidates: 10,
        roster: async () => tree,
        idOf: (c) => c.id,
        labelOf: (c) => c.name,
        renderLine: (c) => `${c.id} | ${c.name}`,
        subject: (basis) => String(basis.name),
        parentIdOf: (c) => c.parent,
      };
      const entries = probabilities
        .slice(0, 4)
        .map((probability, index) => [`c${index}`, probability]);
      const decisionPort: DecisionPort = vi.fn(async () => ({
        answers: {
          selection: {
            type: "choice" as const,
            choice: `c${choiceIndex}`,
            confidence: probabilities[choiceIndex]!,
            probabilities: Object.fromEntries([
              ...entries,
              ["none", probabilities[4]],
            ]),
          },
        },
      }));
      const out = await suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          entity: "product",
          targets: ["categoryId"],
          basis: { name: "frozen dumplings", categoryId: "CAT-BBBB" },
          basisMode: "provided",
        },
        { decisionPort, registry: { "product.categoryId": spec } },
      );

      expect(out.suggestions.categoryId).toBeNull();
      expect(out.outcomes?.categoryId).toMatchObject({
        kind: "evaluated",
        answer: "none",
        confidence: "low",
        probability: null,
        alternatives: expect.not.arrayContaining([
          expect.objectContaining({ value: "CAT-AAAA" }),
        ]),
      });
    },
  );

  it("keeps sibling corrections and refinements while removing ancestor alternatives", async () => {
    interface Node {
      id: string;
      name: string;
      parent: string | null;
    }
    const tree: Node[] = [
      { id: "CAT-AAAA", name: "Food", parent: null },
      { id: "CAT-BBBB", name: "Prepared", parent: "CAT-AAAA" },
      { id: "CAT-CCCC", name: "Snacks", parent: "CAT-AAAA" },
      { id: "CAT-DDDD", name: "Household", parent: null },
    ];
    const spec: ReferenceSuggestSpec<Node> = {
      kind: "reference",
      entity: "productCategory",
      rules: "Pick the one classification.",
      maxCandidates: 10,
      roster: async () => tree,
      idOf: (c) => c.id,
      labelOf: (c) => c.name,
      renderLine: (c) => `${c.id} | ${c.name}`,
      subject: (basis) => String(basis.name),
      parentIdOf: (c) => c.parent,
    };
    const run = async (current: string, choiceIndex: number) => {
      const probabilities =
        choiceIndex === 1
          ? [0.04, 0.9, 0.02, 0.02, 0.02]
          : [0.04, 0.02, 0.9, 0.02, 0.02];
      const decisionPort: DecisionPort = vi.fn(async () => ({
        answers: {
          selection: {
            type: "choice" as const,
            choice: `c${choiceIndex}`,
            confidence: probabilities[choiceIndex]!,
            probabilities: Object.fromEntries([
              ...probabilities
                .slice(0, 4)
                .map((probability, index) => [`c${index}`, probability]),
              ["none", probabilities[4]],
            ]),
          },
        },
      }));
      return suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          entity: "product",
          targets: ["categoryId"],
          basis: { name: "frozen dumplings", categoryId: current },
          basisMode: "provided",
        },
        { decisionPort, registry: { "product.categoryId": spec } },
      );
    };

    const sibling = await run("CAT-BBBB", 2);
    expect(sibling.suggestions.categoryId?.value).toBe("CAT-CCCC");
    expect(
      sibling.suggestions.categoryId?.alternatives.map(
        (alternative) => alternative.value,
      ),
    ).not.toContain("CAT-AAAA");

    const refinement = await run("CAT-AAAA", 1);
    expect(refinement.suggestions.categoryId?.value).toBe("CAT-BBBB");
  });

  it("does not let a saved independent category override suppress an ancestor pick", async () => {
    interface Node {
      id: string;
      name: string;
      parent: string | null;
    }
    const productTree: Node[] = [
      { id: "CAT-AAAA", name: "Food", parent: null },
      { id: "CAT-BBBB", name: "Prepared", parent: "CAT-AAAA" },
      { id: "CAT-CCCC", name: "Snacks", parent: "CAT-AAAA" },
    ];
    const productSpec: ReferenceSuggestSpec<Node> = {
      kind: "reference",
      entity: "productCategory",
      rules: "Pick the one classification.",
      maxCandidates: 10,
      roster: async () => productTree,
      idOf: (c) => c.id,
      labelOf: (c) => c.name,
      renderLine: (c) => `${c.id} | ${c.name}`,
      subject: (basis) => String(basis.name),
      parentIdOf: (c) => c.parent,
    };
    const pickParent = vi.fn<DecisionPort>(async () => ({
      answers: {
        selection: {
          type: "choice" as const,
          choice: "c0",
          confidence: 0.9,
          probabilities: { c0: 0.9, c1: 0.04, c2: 0.04, none: 0.02 },
        },
      },
    }));
    const pickSibling = vi.fn<DecisionPort>(async () => ({
      answers: {
        selection: {
          type: "choice" as const,
          choice: "c2",
          confidence: 0.85,
          probabilities: { c0: 0.1, c1: 0.03, c2: 0.85, none: 0.02 },
        },
      },
    }));

    const productCode = testShortcode("product", "synthetic-dumplings");
    const savedProductContext = {
      kind: "product" as const,
      recordId: parseEntityId(
        "product",
        "00000000-0000-4000-8000-000000000010",
      ),
      publicId: productCode,
      basis: {
        name: "Synthetic dumplings",
        brandId: null,
        model: null,
        notes: null,
        classificationEvidence: null,
      },
      brandName: null,
      productCategories: [],
      taxonomy: [],
    };
    const productOut = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "product",
        entityId: productCode,
        targets: ["categoryId"],
        basis: { name: "Synthetic dumplings", categoryId: "CAT-BBBB" },
        basisMode: "provided",
      },
      {
        decisionPort: pickParent,
        savedContext: savedProductContext,
        precedents: false,
        registry: { "product.categoryId": productSpec },
      },
    );
    expect(productOut.suggestions.categoryId).toMatchObject({
      value: "CAT-AAAA",
      label: "Food",
    });

    const siblingOut = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "product",
        entityId: productCode,
        targets: ["categoryId"],
        basis: { name: "Synthetic dumplings", categoryId: "CAT-BBBB" },
        basisMode: "provided",
      },
      {
        decisionPort: pickSibling,
        savedContext: savedProductContext,
        precedents: false,
        registry: { "product.categoryId": productSpec },
      },
    );
    expect(
      siblingOut.suggestions.categoryId?.alternatives.map((a) => a.value),
    ).toContain("CAT-AAAA");

    const spendingTree: Node[] = [
      { id: "SPC-AAAA", name: "Dining", parent: null },
      { id: "SPC-BBBB", name: "Cafes", parent: "SPC-AAAA" },
      { id: "SPC-CCCC", name: "Groceries", parent: null },
    ];
    const spendingSpec: ReferenceSuggestSpec<Node> = {
      kind: "reference",
      entity: "spendingCategory",
      rules: "Pick the one spending category.",
      maxCandidates: 10,
      roster: async () => spendingTree,
      idOf: (c) => c.id,
      labelOf: (c) => c.name,
      renderLine: (c) => `${c.id} | ${c.name}`,
      subject: (basis) => String(basis.name),
      parentIdOf: (c) => c.parent,
    };
    const expenseCode = testShortcode("expense", "synthetic-bowl");
    const expenseOut = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        entity: "expense",
        entityId: expenseCode,
        targets: ["spendingCategoryId"],
        basis: {
          name: "Synthetic noodle bowl",
          lineKind: "principal",
          spendingCategoryId: "SPC-BBBB",
        },
        basisMode: "provided",
      },
      {
        decisionPort: pickParent,
        savedContext: {
          publicId: expenseCode,
          subject: '{"savedRecord":{"name":"Synthetic noodle bowl"}}',
          categories: [],
          fingerprint: "a".repeat(64),
          declinesSuggestion: () => false,
          hasImportedCategory: false,
          hasSignal: true,
          basis: { name: "Synthetic noodle bowl", lineKind: "principal" },
          truncated: false,
        },
        precedents: false,
        registry: { "expense.spendingCategoryId": spendingSpec },
      },
    );
    expect(expenseOut.suggestions.spendingCategoryId).toMatchObject({
      value: "SPC-AAAA",
      label: "Dining",
    });
  });

  describe("gap-prone Ingredient vocabulary", () => {
    interface Option {
      id: string;
      title: string;
    }
    // Synthetic roster that lacks the product's flavoured oil.
    const roster: Option[] = [
      { id: "ING-AAAA", title: "olive oil" },
      { id: "ING-BBBB", title: "extra virgin olive oil" },
    ];
    const spec: ReferenceSuggestSpec<Option> = {
      ...FIELD_SUGGEST_REGISTRY["product.ingredientId"],
      roster: async () => roster,
      idOf: (c) => c.id,
      labelOf: (c) => c.title,
      renderLine: (c) => c.title,
    };
    const suggest = (
      probability: number,
      choiceIndex: number,
      current?: string,
    ) =>
      suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          entity: "product",
          targets: ["ingredientId"],
          basis: {
            name: "Synthetic garlic-infused oil",
            ...(current ? { ingredientId: current } : {}),
          },
          basisMode: current ? "provided" : "suggested",
        },
        {
          decisionPort: decisionPortAt(choiceIndex, probability),
          registry: { "product.ingredientId": spec },
          // The synthetic Product is food; no category lookup is needed.
          classification: async () => true,
        },
      );

    it("abstains from a low-confidence near miss but keeps it ranked first", async () => {
      const out = await suggest(0.5, 0);
      expect(out.suggestions.ingredientId).toBeNull();
      expect(out.outcomes?.ingredientId).toMatchObject({
        kind: "evaluated",
        answer: "none",
        alternatives: [
          expect.objectContaining({ value: "ING-AAAA", probability: 0.5 }),
          expect.objectContaining({ value: "ING-BBBB" }),
        ],
      });
    });

    it("offers a medium-confidence pick for an empty field", async () => {
      const out = await suggest(0.7, 0);
      expect(out.suggestions.ingredientId).toMatchObject({
        value: "ING-AAAA",
        confidence: "medium",
      });
    });

    it("keeps a saved Ingredient unless the replacement is high confidence", async () => {
      expect(
        (await suggest(0.7, 1, "ING-AAAA")).suggestions.ingredientId,
      ).toBeNull();
      expect(
        (await suggest(0.9, 1, "ING-AAAA")).suggestions.ingredientId,
      ).toMatchObject({ value: "ING-BBBB", confidence: "high" });
    });
  });

  it("rejects an unknown target without calling the model", async () => {
    const decisionPort = decisionPortPicking();

    await expect(
      suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          basisMode: "provided",
          entity: "task",
          targets: ["notAField"],
          basis: {},
        },
        { decisionPort },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "SUGGEST_FIELD_UNKNOWN",
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it.each(["tax", "auto", null])(
    "forbids project suggestions for adjustment drafts with line kind %s",
    async (lineKind) => {
      const decisionPort = decisionPortPicking("Kitchen Remodel");
      await expect(
        suggestFields(
          fakeDb,
          { runId: fixtureRunId },
          {
            basisMode: "provided",
            entity: "expense",
            targets: ["projectId"],
            basis: { name: "Sales tax", lineKind },
          },
          {
            decisionPort,
            registry: { "expense.projectId": fakeProjectSpec() },
          },
        ),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        reason: "SUGGEST_FIELD_FORBIDDEN",
      });
      expect(decisionPort).not.toHaveBeenCalled();
    },
  );

  // Regression guard: a record panel asks for every target at once, so one
  // refused target must not fail the request for the allowed ones.
  it("drops a refused target and still suggests the allowed ones", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel");
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "expense",
        targets: ["projectId", "costType"],
        basis: { name: "Sales tax", lineKind: "tax" },
      },
      { decisionPort, registry: { "expense.projectId": fakeProjectSpec() } },
    );
    expect(result.suggestions.projectId).toBeUndefined();
    expect(decisionPort).toHaveBeenCalled();
  });

  it("does not infer a principal role from a draft name before project suggestions", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel");
    await expect(
      suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          basisMode: "suggested",
          entity: "expense",
          targets: ["projectId"],
          basis: { name: "Kitchen shelf", lineKind: "auto" },
        },
        {
          decisionPort,
          registry: { "expense.projectId": fakeProjectSpec() },
        },
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      reason: "SUGGEST_FIELD_FORBIDDEN",
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("excludes an inherited target using the authoritative draft snapshot", async () => {
    const decisionPort = decisionPortPicking("electrical:");
    const fieldResolutions = {
      trade: {
        mode: "inherit" as const,
        storedValue: null,
        value: "plumbing",
        fallbackValue: "plumbing",
        source: "Project default",
        sourceEntity: {
          entityKind: "project" as const,
          entityId: "PRJ-AAAA",
          name: null,
        },
        matchesFallback: true,
        canReset: false,
      },
    };
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "suggested",
        entity: "expense",
        targets: ["trade"],
        basis: { name: "replace a valve", trade: null },
      },
      {
        decisionPort,
        resolveInheritance: async () => fieldResolutions,
      },
    );

    expect(result).toMatchObject({
      suggestions: {},
      outcomes: { trade: { kind: "skipped", reason: "resolved" } },
      fields: {
        trade: {
          current: { assignment: { kind: "inherit" } },
          result: {
            kind: "live",
            decision: {
              outcome: { kind: "value", value: "plumbing" },
              provenance: {
                kind: "inherited",
                source: fieldResolutions.trade.sourceEntity,
              },
            },
          },
        },
      },
      eligibleTargets: [],
    });
    expect(result).not.toHaveProperty("fieldResolutions");
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it("suggests only unresolved inherited targets and uses effective inherited basis", async () => {
    const decisionPort = decisionPortPicking("electrical:");
    const fieldResolutions = {
      projectId: {
        mode: "inherit" as const,
        storedValue: null,
        value: "PRJ-AAAA",
        fallbackValue: "PRJ-AAAA",
        source: "Parent task",
        sourceEntity: {
          entityKind: "task" as const,
          entityId: "TSK-PARENT",
          name: null,
        },
        matchesFallback: true,
        canReset: false,
      },
      trade: {
        mode: "inherit" as const,
        storedValue: null,
        value: null,
        fallbackValue: null,
        source: "No trade source",
        sourceEntity: null,
        matchesFallback: true,
        canReset: false,
      },
    };
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "suggested",
        entity: "task",
        targets: ["projectId", "trade"],
        basis: { name: "replace panel", projectId: null },
      },
      {
        decisionPort,
        resolveInheritance: async () => fieldResolutions,
        resolveLabels: async () => new Map([["PRJ-AAAA", "Kitchen Remodel"]]),
        registry: { "task.projectId": fakeProjectSpec() },
      },
    );

    expect(result.eligibleTargets).toEqual(["trade"]);
    expect(result.suggestions.projectId).toBeUndefined();
    expect(result.suggestions.trade?.value).toBe("electrical");
    // (g) an inheritance-ineligible target is never asked either.
    expect(result.outcomes?.projectId).toEqual({
      kind: "skipped",
      reason: "resolved",
    });
    expect(decisionPort.mock.calls[0]?.[0].state).toContain("Kitchen Remodel");
  });

  it("never suggests a value that follows a purchase's items, even when provided", async () => {
    const decisionPort = decisionPortPicking("electrical:");
    const followsItems = {
      mode: "allocated" as const,
      storedValue: null,
      value: "electrical",
      fallbackValue: null,
      source: "Principal line allocation",
      sourceEntity: null,
      matchesFallback: true,
      canReset: false,
    };
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "expense",
        targets: ["trade"],
        basis: { name: "sales tax", lineKind: "tax", trade: null },
      },
      {
        decisionPort,
        resolveInheritance: async () => ({ trade: followsItems }),
      },
    );
    expect(result.eligibleTargets).toEqual([]);
    expect(result.outcomes?.trade).toEqual({
      kind: "skipped",
      reason: "resolved",
    });
    expect(result.fields?.trade).toMatchObject({
      current: { controls: { kind: "readonly", reason: "allocated" } },
      result: { kind: "live", decision: { provenance: { kind: "allocated" } } },
    });
    expect(decisionPort).not.toHaveBeenCalled();
  });

  it.each([
    {
      basisMode: "suggested",
      future: "false",
      cost: "0.00",
      quantity: "-0.5",
      eligible: false,
    },
    {
      basisMode: "provided",
      future: "false",
      cost: "0",
      quantity: "-1",
      eligible: false,
    },
    {
      basisMode: "suggested",
      future: "true",
      cost: "0",
      quantity: "-1",
      eligible: true,
    },
    {
      basisMode: "suggested",
      future: "false",
      cost: "0",
      quantity: "1",
      eligible: true,
    },
    {
      basisMode: "suggested",
      future: "false",
      cost: null,
      quantity: "-1",
      eligible: true,
    },
  ] as const)(
    "sets trade eligibility to $eligible in $basisMode mode with future=$future, cost=$cost and quantity=$quantity",
    async ({ basisMode, future, cost, quantity, eligible }) => {
      const decisionPort = decisionPortPicking("electrical:");
      const result = await suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          basisMode,
          entity: "expense",
          targets: ["trade"],
          basis: {
            name: "Discard damaged cable",
            lineKind: "auto",
            productId: testShortcode("product", "discarded-cable"),
            cost,
            productQuantity: quantity,
            future,
          },
        },
        { decisionPort, resolveLabels: async () => new Map() },
      );

      expect(result.eligibleTargets).toEqual(eligible ? ["trade"] : []);
      expect(decisionPort).toHaveBeenCalledTimes(eligible ? 1 : 0);
      expect(result.suggestions.trade !== undefined).toBe(eligible);
    },
  );

  it("passes typed Expense context to draft inheritance", async () => {
    const resolveExpense = vi
      .spyOn(draftSuggestionResolvers, "resolveExpense")
      .mockResolvedValue({});
    try {
      await resolveFieldSuggestionDraft(fakeDb, {
        entity: "expense",
        draft: { cost: "0", productQuantity: "-0.5", future: "false" },
      });
      expect(resolveExpense).toHaveBeenCalledWith(fakeDb, {
        cost: 0,
        productQuantity: -0.5,
        future: false,
      });
    } finally {
      resolveExpense.mockRestore();
    }
  });

  it("does not invent an empty allocation outcome before draft shares are evaluated", async () => {
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "expense",
        targets: ["trade"],
        basis: { name: "sales tax", lineKind: "tax", trade: null },
      },
      {
        resolveInheritance: async () => ({
          trade: {
            mode: "allocated",
            storedValue: null,
            value: null,
            fallbackValue: null,
            source: "Follows items",
            sourceEntity: null,
            matchesFallback: true,
            canReset: false,
          },
        }),
      },
    );
    expect(result.fields?.trade).toMatchObject({
      current: { controls: { kind: "readonly", reason: "allocated" } },
      result: { kind: "missing" },
    });
    expect(result.eligibleTargets).toEqual([]);
  });

  it("allows provided alternatives for explicit None without using a sibling proposal as evidence", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel", "electrical:");
    const fieldResolutions = {
      projectId: {
        mode: "none" as const,
        storedValue: null,
        value: null,
        fallbackValue: "PRJ-BBBB",
        source: "Task override",
        sourceEntity: null,
        matchesFallback: false,
        canReset: true,
      },
      trade: {
        mode: "inherit" as const,
        storedValue: null,
        value: null,
        fallbackValue: null,
        source: "No trade source",
        sourceEntity: null,
        matchesFallback: true,
        canReset: false,
      },
    };
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "task",
        targets: ["projectId", "trade"],
        basis: { name: "replace panel", projectId: null },
      },
      {
        decisionPort,
        resolveInheritance: async () => fieldResolutions,
        resolveLabels: async () => new Map([["PRJ-AAAA", "Kitchen Remodel"]]),
        registry: { "task.projectId": fakeProjectSpec() },
      },
    );

    expect(result.eligibleTargets).toEqual(["projectId", "trade"]);
    expect(result.suggestions.projectId?.value).toBe("PRJ-AAAA");
    const tradeCall = decisionPort.mock.calls.find(([call]) =>
      Object.values(call.questions.selection.criteria).some((label) =>
        label.startsWith("electrical:"),
      ),
    );
    expect(tradeCall?.[0].state).not.toContain("Kitchen Remodel");
  });

  it("keeps a proposed project out of an unresolved trade decision", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel", "electrical:");
    const unresolved = {
      mode: "inherit" as const,
      storedValue: null,
      value: null,
      fallbackValue: null,
      source: "No source",
      sourceEntity: null,
      matchesFallback: true,
      canReset: false,
    };
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "suggested",
        entity: "task",
        targets: ["projectId", "trade"],
        basis: { name: "replace panel", projectId: null },
      },
      {
        decisionPort,
        resolveInheritance: async () => ({
          projectId: unresolved,
          trade: unresolved,
        }),
        resolveLabels: async () => new Map([["PRJ-AAAA", "Kitchen Remodel"]]),
        registry: { "task.projectId": fakeProjectSpec() },
      },
    );

    expect(result.eligibleTargets).toEqual(["projectId", "trade"]);
    expect(result.suggestions.projectId?.value).toBe("PRJ-AAAA");
    expect(result.suggestions.trade?.value).toBe("electrical");
    const tradeCall = decisionPort.mock.calls.find(([call]) =>
      Object.values(call.questions.selection.criteria).some((label) =>
        label.startsWith("electrical:"),
      ),
    );
    expect(tradeCall).toBeDefined();
    expect(tradeCall?.[0].state).not.toContain("Kitchen Remodel");
  });

  it("uses only the supplied project label as evidence for an expense trade", async () => {
    const decisionPort = decisionPortPicking("Kitchen Remodel", "electrical:");
    const resolveLabels = vi.fn(
      async (_db: Database, codes: readonly string[]) => {
        const byCode = new Map<string, string>();
        for (const code of codes) {
          byCode.set(
            code,
            code === "PRJ-EXPLICIT" ? "Explicit Project" : "Kitchen Remodel",
          );
        }
        return byCode;
      },
    );

    const independent = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "suggested",
        entity: "expense",
        targets: ["projectId", "trade"],
        basis: {
          name: "panel upgrade",
          lineKind: "principal",
          projectId: null,
        },
      },
      {
        decisionPort,
        resolveLabels,
        registry: { "expense.projectId": fakeProjectSpec() },
      },
    );
    expect(independent.suggestions.projectId?.value).toBe("PRJ-AAAA");
    expect(independent.suggestions.trade?.value).toBe("electrical");
    const tradeRequest = (port: typeof decisionPort) =>
      port.mock.calls.find(([call]) =>
        Object.values(call.questions.selection.criteria).some((label) =>
          label.startsWith("electrical:"),
        ),
      )?.[0];
    expect(tradeRequest(decisionPort)).toBeDefined();
    expect(tradeRequest(decisionPort)?.state).not.toContain("Kitchen Remodel");

    // A client-supplied `projectId` wins over the sibling target's own
    // resolution, even though `projectId` is requested in the same call.
    const explicitDecisionPort = decisionPortPicking(
      "Deck Build",
      "electrical:",
    );
    const explicit = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "suggested",
        entity: "expense",
        targets: ["projectId", "trade"],
        basis: {
          name: "panel upgrade",
          lineKind: "principal",
          projectId: "PRJ-EXPLICIT",
        },
      },
      {
        decisionPort: explicitDecisionPort,
        resolveLabels,
        registry: { "expense.projectId": fakeProjectSpec() },
      },
    );
    expect(explicit.suggestions.trade?.value).toBe("electrical");
    const explicitTradeCall = tradeRequest(explicitDecisionPort);
    expect(explicitTradeCall?.state).toContain('Project: "Explicit Project"');
  });
});

describe("product.tags deterministic prune", () => {
  const spec = FIELD_SUGGEST_REGISTRY["product.tags"];
  const noCategories = async () => [];
  const prune = (brandLabel: string | null) =>
    spec.deterministic(
      { brandId: brandLabel, categoryId: null, aliases: null },
      {
        brandId: brandLabel ? "VEN-AAAA" : null,
        tags: JSON.stringify(["acme", "m18"]),
      },
      fakeDb,
      noCategories,
    );

  it("flags a tag restating the selected Brand and keeps a compatibility tag", async () => {
    expect(await prune("Acme")).toEqual([
      { value: "acme", reason: "brandName", matched: "Acme" },
    ]);
  });

  it("follows a switched or cleared Brand", async () => {
    expect(await prune("Beta Tools")).toEqual([]);
    expect(await prune(null)).toEqual([]);
  });
});

describe("location.tags deterministic prune", () => {
  const spec = FIELD_SUGGEST_REGISTRY["location.tags"];

  it("flags tags restating the name, an alias, the type or the parent", async () => {
    expect(
      await spec.deterministic(
        {
          name: "Tool wall",
          aliases: JSON.stringify(["Pegboard"]),
          type: "Shelf",
          parentId: "Garage",
        },
        {
          tags: JSON.stringify([
            "tool-wall",
            "pegboards",
            "shelf",
            "garage",
            "m18",
          ]),
        },
      ),
    ).toEqual([
      { value: "tool-wall", reason: "name", matched: "Tool wall" },
      { value: "pegboards", reason: "alias", matched: "Pegboard" },
      { value: "shelf", reason: "type", matched: "Shelf" },
      { value: "garage", reason: "parent", matched: "Garage" },
    ]);
    expect(spec.maxDecisionCandidates).toBe(0);
  });
});

describe("suggestFields with Clairic enum decision models", () => {
  afterEach(() => {
    cfEnv.setCfEnv(undefined);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubWorkersAiEgress(
    pickFor: (choices: readonly string[]) => string | null,
  ) {
    const sent: { model: string; query: Record<string, unknown> }[] = [];
    cfEnv.setCfEnv(
      fromPartial<Env>({
        AI_GATEWAY_EGRESS: {
          getByName: () =>
            fromPartial<ReturnType<Env["AI_GATEWAY_EGRESS"]["getByName"]>>({
              fetch: async (request: Request) => {
                const body = gatewayEgressInput.parse(await request.json());
                const model = body.endpoint.replace("run/", "");
                sent.push({ model, query: body.query });
                const fields = body.query.fields as {
                  selection: { enum: string[] };
                };
                const picked = pickFor(fields.selection.enum);
                return Response.json({
                  result: {
                    answers: {
                      selection: {
                        type: "enum",
                        value: picked,
                        valid: true,
                        complete: true,
                        p_null: picked === null ? 0.85 : 0.01,
                        confidence: picked === null ? 0.85 : 0.99,
                      },
                    },
                    usage: { input_tokens: 180, output_tokens: 6 },
                  },
                });
              },
            }),
        },
      }),
    );
    return sent;
  }

  it.each([EXTRACTION_MODEL, EXTRACTION_ESCALATION_MODEL] as const)(
    "evaluates reference, enum, and prune targets via %s as review-only without auto-qualification",
    async (decisionModel) => {
      const usageSpy = vi
        .spyOn(usageModule, "recordFeatureUsage")
        .mockResolvedValue(undefined);
      const sent = stubWorkersAiEgress(
        (choices) =>
          choices.find((choice) => choice.includes("Kitchen Remodel")) ??
          choices.find((choice) => choice.startsWith("electrical:")) ??
          choices[0] ??
          null,
      );

      const produced = await runProduce(async () => ({
        output: await suggestFields(
          fakeDb,
          { runId: fixtureRunId },
          {
            basisMode: "provided",
            entity: "expense",
            targets: ["projectId", "trade"],
            basis: {
              name: "Synthetic circuit breaker box",
              lineKind: "principal",
              projectId: null,
            },
          },
          {
            applicationCache: false,
            decisionModel,
            resolveInheritance: async () => ({}),
            classification: async () => true,
            registry: { "expense.projectId": fakeProjectSpec() },
          },
        ),
      }));
      if (produced.status === "failed") throw produced.error;
      const out = produced.value.output;

      expect(sent.map((call) => call.model)).toEqual([
        decisionModel,
        decisionModel,
      ]);
      for (const call of sent) {
        expect(call.query.fields).toMatchObject({
          selection: {
            type: "enum",
            nullable: true,
            instructions: expect.any(String),
            enum: expect.any(Array),
          },
        });
      }
      expect(usageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          feature: "field-suggestion",
          tier: "extraction",
          model: decisionModel,
        }),
        expect.objectContaining({
          operation: "suggestFields.expense.projectId",
        }),
        expect.objectContaining({
          inputTokens: 180,
          outputTokens: 6,
          status: "succeeded",
        }),
      );

      expect(out.suggestions.projectId).toMatchObject({
        value: "PRJ-AAAA",
        label: "Kitchen Remodel",
        confidence: "low",
        probability: null,
        alternatives: [],
      });
      expect(out.outcomes?.projectId).toEqual({
        kind: "evaluated",
        answer: "pick",
        confidence: "low",
        probability: null,
        alternatives: [],
      });
      expect(out.suggestions.trade).toMatchObject({
        value: "electrical",
        confidence: "low",
        probability: null,
        alternatives: [],
      });
      expect(
        decideField({
          apply: "auto",
          fillOnly: false,
          current: null,
          currentUndecided: true,
          personHolds: false,
          vetoed: [],
          replaced: [],
          proposal: {
            value: out.suggestions.trade!.value!,
            label: out.suggestions.trade!.label,
            confidence: out.suggestions.trade!.probability,
            runnerUp: null,
          },
        }),
      ).toEqual({
        kind: "keep",
        reason: "The model supplied no probability",
      });

      const producedPrune = await runProduce(async () => ({
        output: await suggestFields(
          fakeDb,
          { runId: fixtureRunId },
          {
            basisMode: "provided",
            entity: "product",
            targets: ["tags"],
            basis: {
              name: "Synthetic cordless driver",
              tags: JSON.stringify(["m18"]),
            },
          },
          {
            applicationCache: false,
            decisionModel,
            resolveInheritance: async () => ({}),
            classification: async () => true,
            categoryOptions: async () => [],
          },
        ),
      }));
      if (producedPrune.status === "failed") throw producedPrune.error;
      const pruneOut = producedPrune.value.output;
      expect(pruneOut.suggestions.tags).toBeNull();
      expect(pruneOut.outcomes?.tags).toEqual({
        kind: "evaluated",
        answer: "none",
        confidence: "low",
        probability: null,
        alternatives: [],
      });
    },
  );

  it("describes suggestFields decisionModel across selectable providers without a stale hardcoded model list", () => {
    const description = aiContract.ops.suggestFields.description ?? "";
    expect(description).toContain("decisionModel");
    expect(description).toContain("Clairic");
    expect(description).toContain("Gemini Decisions");
    expect(description).toContain("OpenAI Decisions");
    expect(description).not.toContain(DECISION_MODEL);
    expect(description).not.toContain(VISION_DECISION_MODEL);
    expect(description).not.toContain(CHAT_CLASSIFIER_MODEL);
  });

  it("keeps outcome none when Clairic returns null with no ranking on a bestGuess field", async () => {
    vi.spyOn(usageModule, "recordFeatureUsage").mockResolvedValue(undefined);
    stubWorkersAiEgress(() => null);
    const categories = [
      {
        id: "CAT-AAAA",
        name: "Groceries",
        path: "Food > Groceries",
        parentId: null,
        groupOnly: false,
      },
      {
        id: "CAT-BBBB",
        name: "Dining",
        path: "Food > Dining",
        parentId: null,
        groupOnly: false,
      },
    ];
    const produced = await runProduce(async () => ({
      output: await suggestFields(
        fakeDb,
        { runId: fixtureRunId },
        {
          basisMode: "provided",
          entity: "expense",
          targets: ["spendingCategoryId"],
          basis: {
            name: "Synthetic miscellaneous receipt",
            lineKind: "principal",
          },
        },
        {
          applicationCache: false,
          decisionModel: EXTRACTION_MODEL,
          resolveInheritance: async () => ({}),
          classification: async () => true,
          registry: {
            "expense.spendingCategoryId": {
              ...FIELD_SUGGEST_REGISTRY["expense.spendingCategoryId"],
              roster: async () => categories,
            },
          },
        },
      ),
    }));
    if (produced.status === "failed") throw produced.error;
    expect(produced.value.output.suggestions.spendingCategoryId).toBeNull();
    expect(produced.value.output.outcomes?.spendingCategoryId).toEqual({
      kind: "evaluated",
      answer: "none",
      confidence: "low",
      probability: null,
      alternatives: [],
    });
  });
});

describe("bestGuess spending category fallback", () => {
  const categories = [
    {
      id: "CAT-AAAA",
      name: "Groceries",
      path: "Food > Groceries",
      parentId: null,
      groupOnly: false,
      emoji: null,
    },
    {
      id: "CAT-BBBB",
      name: "Dining",
      path: "Food > Dining",
      parentId: null,
      groupOnly: false,
      emoji: null,
    },
    {
      id: "CAT-CCCC",
      name: "Household",
      path: "Home > Household",
      parentId: null,
      groupOnly: false,
      emoji: null,
    },
  ];

  const categoryRegistryOverride = (
    key:
      | "expense.spendingCategoryId"
      | "vendor.defaultSpendingCategoryId"
      | "purchase.spendingCategoryId",
  ) => ({
    [key]: {
      ...FIELD_SUGGEST_REGISTRY[key],
      roster: async () => categories,
    },
  });

  it("opts in only expense.spendingCategoryId and vendor.defaultSpendingCategoryId on policy", () => {
    expect(
      FIELD_SUGGEST_DECISIONS["expense.spendingCategoryId"].bestGuess,
    ).toBe(true);
    expect(
      FIELD_SUGGEST_DECISIONS["vendor.defaultSpendingCategoryId"].bestGuess,
    ).toBe(true);
    expect(
      FIELD_SUGGEST_DECISIONS["purchase.spendingCategoryId"].bestGuess,
    ).toBeUndefined();
    const rows = fieldDecisionRows();
    expect(
      rows.find((row) => row.key === "expense.spendingCategoryId")?.bestGuess,
    ).toBe(true);
    expect(
      rows.find((row) => row.key === "vendor.defaultSpendingCategoryId")
        ?.bestGuess,
    ).toBe(true);
    expect(
      rows.find((row) => row.key === "purchase.spendingCategoryId")?.bestGuess,
    ).toBeUndefined();
  });

  it.each<{
    entity: "expense" | "vendor";
    target: string;
    key: "expense.spendingCategoryId" | "vendor.defaultSpendingCategoryId";
    basis: Record<string, string | null>;
  }>([
    {
      entity: "expense",
      target: "spendingCategoryId",
      key: "expense.spendingCategoryId",
      basis: { name: "Synthetic corner market item", lineKind: "principal" },
    },
    {
      entity: "vendor",
      target: "defaultSpendingCategoryId",
      key: "vendor.defaultSpendingCategoryId",
      basis: { name: "Synthetic General Store" },
    },
  ])(
    "turns none into a low-confidence guess with true probability for $key while still offering none",
    async ({ entity, target, key, basis }) => {
      const decisionPort = decisionPortNone({
        c0: 0.25,
        c1: 0.15,
        c2: 0.05,
        none: 0.55,
      });
      const result = fieldSuggestionsOut.parse(
        await suggestFields(
          fakeDb,
          { runId: fixtureRunId },
          { basisMode: "provided", entity, targets: [target], basis },
          {
            decisionPort,
            classification: async () => true,
            registry: categoryRegistryOverride(key),
          },
        ),
      );
      // `none` must remain offered so candidate probabilities are not renormalized.
      const sent = vi.mocked(decisionPort).mock.calls[0]?.[0];
      expect(sent?.questions.selection.criteria.none).toBeDefined();

      expect(result.suggestions[target]).toEqual({
        value: "CAT-AAAA",
        label: "Groceries",
        detail: "Food > Groceries",
        confidence: "low",
        probability: 0.25,
        reasoning: "",
        alternatives: [
          {
            value: "CAT-BBBB",
            label: "Dining",
            detail: "Food > Dining",
            probability: 0.15,
          },
          {
            value: "CAT-CCCC",
            label: "Household",
            detail: "Home > Household",
            probability: 0.05,
          },
        ],
        operation: "set",
        removals: [],
      });
      expect(result.outcomes?.[target]).toEqual({
        kind: "evaluated",
        answer: "guess",
        confidence: "low",
        probability: 0.25,
        alternatives: [
          {
            value: "CAT-BBBB",
            label: "Dining",
            detail: "Food > Dining",
            probability: 0.15,
          },
          {
            value: "CAT-CCCC",
            label: "Household",
            detail: "Home > Household",
            probability: 0.05,
          },
        ],
      });
    },
  );

  it("keeps purchase.spendingCategoryId returning none when the model chooses none", async () => {
    const decisionPort = decisionPortNone({
      c0: 0.25,
      c1: 0.15,
      c2: 0.05,
      none: 0.55,
    });
    const result = await suggestFields(
      fakeDb,
      { runId: fixtureRunId },
      {
        basisMode: "provided",
        entity: "purchase",
        targets: ["spendingCategoryId"],
        basis: { displayLabel: "Synthetic mixed basket" },
      },
      {
        decisionPort,
        classification: async () => true,
        registry: categoryRegistryOverride("purchase.spendingCategoryId"),
      },
    );
    expect(result.suggestions.spendingCategoryId).toBeNull();
    expect(result.outcomes?.spendingCategoryId).toEqual({
      kind: "evaluated",
      answer: "none",
      confidence: "low",
      probability: 0.55,
      alternatives: [
        {
          value: "CAT-AAAA",
          label: "Groceries",
          detail: "Food > Groceries",
          probability: 0.25,
        },
        {
          value: "CAT-BBBB",
          label: "Dining",
          detail: "Food > Dining",
          probability: 0.15,
        },
        {
          value: "CAT-CCCC",
          label: "Household",
          detail: "Home > Household",
          probability: 0.05,
        },
      ],
    });
  });

  it("never lets decideField apply or queue a guess even on an auto field", () => {
    expect(
      decideField({
        apply: "auto",
        fillOnly: false,
        current: null,
        currentUndecided: true,
        personHolds: false,
        vetoed: [],
        replaced: [],
        outcome: "guess",
        proposal: {
          value: "CAT-AAAA",
          label: "Groceries",
          confidence: 0.99,
          runnerUp: null,
        },
      }),
    ).toEqual({
      kind: "keep",
      reason: "Cubby made a low-confidence best guess",
    });
  });

  it("matches decideField vetoes across merged reference ids on both sides", () => {
    const absorbed = "00000000-0000-4000-8000-000000000011";
    const survivor = "00000000-0000-4000-8000-000000000012";
    const survivors = new Map([[absorbed, survivor]]);

    // Vetoed absorbed id blocks a proposal naming the survivor.
    expect(
      decideField({
        apply: "auto",
        fillOnly: false,
        current: null,
        currentUndecided: true,
        personHolds: false,
        vetoed: [absorbed],
        survivors,
        replaced: [],
        proposal: {
          value: survivor,
          label: "Survivor",
          confidence: 0.96,
          runnerUp: null,
        },
      }),
    ).toEqual({
      kind: "keep",
      reason: "A person ruled this value out",
    });

    // Vetoed survivor id blocks a proposal naming the absorbed id.
    expect(
      decideField({
        apply: "review",
        fillOnly: false,
        current: null,
        currentUndecided: true,
        personHolds: false,
        vetoed: [survivor],
        survivors,
        replaced: [],
        proposal: {
          value: absorbed,
          label: "Absorbed",
          confidence: 0.96,
          runnerUp: null,
        },
      }),
    ).toEqual({
      kind: "keep",
      reason: "A person ruled this value out",
    });

    // Merging the vetoed record into the stored one must not clear the stored value.
    expect(
      decideField({
        apply: "auto",
        fillOnly: true,
        current: survivor,
        currentUndecided: false,
        personHolds: false,
        vetoed: [absorbed],
        survivors,
        replaced: [],
        proposal: null,
      }),
    ).toEqual({ kind: "keep", reason: "Cubby proposed no value" });
  });

  it("changes fieldPredictionHash only for expense.spendingCategoryId and vendor.defaultSpendingCategoryId", async () => {
    const recordId = "00000000-0000-4000-8000-000000000099";
    const semanticCategories = categories.map(
      ({ emoji: _emoji, ...rest }) => rest,
    );
    const savedContext = fromPartial<
      NonNullable<Parameters<typeof fieldPredictionHash>[1]["savedContext"]>
    >({
      subject: "Synthetic spending evidence",
      categories,
    });
    const legacyHashFor = (entity: string, field: string) =>
      fieldAnswerHash(
        FIELD_SUGGESTION_FEATURE.feature,
        FIELD_SUGGESTION_FEATURE.promptVersion,
        {
          entity,
          field,
          recordId,
          models: fieldPredictionModels,
          subject: "Synthetic spending evidence",
          categories: semanticCategories,
        },
      );

    const expenseHash = await fieldPredictionHash(fakeDb, {
      entity: "expense",
      field: "spendingCategoryId",
      recordId,
      row: {},
      precedents: [],
      savedContext,
    });
    const vendorCategoryHash = await fieldPredictionHash(fakeDb, {
      entity: "vendor",
      field: "defaultSpendingCategoryId",
      recordId,
      row: {},
      precedents: [],
      savedContext,
    });
    const purchaseHash = await fieldPredictionHash(fakeDb, {
      entity: "purchase",
      field: "spendingCategoryId",
      recordId,
      row: {},
      precedents: [],
      savedContext,
    });
    const vendorProfileHash = await fieldPredictionHash(fakeDb, {
      entity: "vendor",
      field: "spendingProfile",
      recordId,
      row: {},
      precedents: [],
      savedContext,
    });

    expect(expenseHash).not.toBe(
      await legacyHashFor("expense", "spendingCategoryId"),
    );
    expect(vendorCategoryHash).not.toBe(
      await legacyHashFor("vendor", "defaultSpendingCategoryId"),
    );
    expect(purchaseHash).toBe(
      await legacyHashFor("purchase", "spendingCategoryId"),
    );
    expect(vendorProfileHash).toBe(
      await legacyHashFor("vendor", "spendingProfile"),
    );
  });
});
