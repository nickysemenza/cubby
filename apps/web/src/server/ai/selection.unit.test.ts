import { runEntityId } from "@cubby/schemas/identifiers";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  DECISION_MAX_CANDIDATES,
  type DecisionPort,
} from "~/server/ai/decision-model";
import { type AiSelectionSpec } from "~/server/ai/policy/decision-choice";
import {
  type AiSelectionPort,
  type AiSelectionUsage,
  runAiSelection,
} from "~/server/ai/selection";
import { createDatabase } from "~/server/db/database-runtime";

import { withAiInputs } from "./evaluation-inputs";
import { FIELD_SUGGESTION_FEATURE } from "./policy/features";

const db = createDatabase(() => {
  throw new Error("Selection unit ports do not resolve a database runtime");
});

const usage: AiSelectionUsage = {
  db,
  runId: runEntityId.parse("00000000-0000-4000-8000-000000000001"),
  operation: "test-select",
  cacheStatus: "none",
};

interface Widget {
  id: string;
  label: string;
}

// Any decision feature record will do here: `runAiSelection` only forwards
// it to `runDecisionChoice`, whose own contract is covered in `decision-model.unit.test.ts`.
const spec: AiSelectionSpec<Widget> = {
  feature: FIELD_SUGGESTION_FEATURE,
  rules: "Pick the widget that best matches the subject.",
  idOf: (widget) => widget.id,
  renderLine: (widget) => `${widget.id}: ${widget.label}`,
  maxCandidates: 2,
};

const widgets: Widget[] = [
  { id: "a", label: "red" },
  { id: "b", label: "blue" },
  { id: "c", label: "green" },
];

function decisionPortFor(
  choice: string,
  probabilities: Record<string, number>,
) {
  const port: DecisionPort = vi.fn(async () => ({
    answers: {
      selection: {
        type: "choice" as const,
        choice,
        confidence: 0.9,
        probabilities,
      },
    },
  }));
  return port;
}

describe("runAiSelection", () => {
  it("captures canonical roster identities even when their rendered labels are equal", async () => {
    const prepare = (id: string) =>
      withAiInputs(true, () =>
        runAiSelection(
          { ...spec, renderLine: (widget) => widget.label },
          {
            subject: "Synthetic equal-label selection",
            candidates: [{ id, label: "Same label" }],
            usage,
          },
        ),
      );
    const first = await prepare("synthetic-first-record");
    const second = await prepare("synthetic-second-record");
    expect(first.inputs).toHaveLength(2);
    expect(first.inputs[0]?.fingerprint).not.toBe(
      second.inputs[0]?.fingerprint,
    );
    expect(first.inputs[1]?.fingerprint).toBe(second.inputs[1]?.fingerprint);
  });
  it("asks the decision model over the rendered shortlist plus a none choice, and resolves the index", async () => {
    const decisionPort = decisionPortFor("c0", {
      c0: 0.9,
      c1: 0.05,
      none: 0.05,
    });

    const outcome = await runAiSelection(spec, {
      subject: "find the red one",
      candidates: widgets.slice(0, 2),
      usage,
      decisionPort,
    });

    expect(decisionPort).toHaveBeenCalledWith({
      state: "find the red one",
      questions: {
        selection: {
          type: "choice",
          instructions: expect.stringContaining(spec.rules),
          criteria: {
            c0: "a: red",
            c1: "b: blue",
            none: expect.any(String),
          },
        },
      },
    });
    expect(outcome).toEqual({
      selected: { id: "a", label: "red" },
      confidence: "high",
      probability: 0.9,
      reasoning: "",
      alternatives: [
        { candidate: { id: "b", label: "blue" }, probability: 0.05 },
      ],
      distribution: [
        { candidate: { id: "a", label: "red" }, probability: 0.9 },
        { candidate: { id: "b", label: "blue" }, probability: 0.05 },
      ],
      evaluated: true,
    });
  });

  it("resolves a none answer to null while keeping the decision model's confidence", async () => {
    const outcome = await runAiSelection(spec, {
      subject: "x",
      candidates: widgets.slice(0, 2),
      usage,
      decisionPort: decisionPortFor("none", { c0: 0.2, c1: 0.1, none: 0.7 }),
    });

    expect(outcome).toMatchObject({ selected: null, confidence: "medium" });
  });

  it("returns null without calling the model when there are no candidates", async () => {
    const decisionPort: DecisionPort = vi.fn();

    const outcome = await runAiSelection(spec, {
      subject: "x",
      candidates: [],
      usage,
      decisionPort,
    });

    expect(decisionPort).not.toHaveBeenCalled();
    expect(outcome.selected).toBeNull();
    expect(outcome.confidence).toBe("low");
    expect(outcome.alternatives).toEqual([]);
    expect(outcome.evaluated).toBe(false);
  });

  it("truncates candidates to maxCandidates before choosing", async () => {
    const decisionPort = decisionPortFor("c1", { c0: 0.1, c1: 0.8, none: 0.1 });

    const outcome = await runAiSelection(spec, {
      subject: "x",
      candidates: widgets,
      usage,
      decisionPort,
    });

    // "c" was truncated away before the decision model ever saw it.
    expect(decisionPort).toHaveBeenCalledWith(
      expect.objectContaining({
        questions: {
          selection: expect.objectContaining({
            criteria: { c0: "a: red", c1: "b: blue", none: expect.any(String) },
          }),
        },
      }),
    );
    expect(outcome.selected).toEqual({ id: "b", label: "blue" });
  });
});

// A consumer declares its prompt-size bound in its own terms (location
// suggestion allows 400) and never learns the decision tier's; a roster
// larger than the decision model takes in one choice overflows to the fast chat tier and
// its id-echo answer, rather than throwing or being silently truncated.
describe("runAiSelection overflow", () => {
  const roster = Array.from(
    { length: DECISION_MAX_CANDIDATES + 1 },
    (_, i) => ({
      id: `w${i}`,
      label: `widget ${i}`,
    }),
  );
  const bigSpec = { ...spec, maxCandidates: 400 };

  it("shows candidate identities when a positional choice renderer overflows", async () => {
    const select = vi.fn<AiSelectionPort["select"]>(async () => ({
      selectedId: "b",
      confidence: "high" as const,
      reasoning: "matching candidate",
    }));
    const candidates = widgets.slice(0, 2);
    const outcome = await runAiSelection(
      { ...spec, renderLine: (widget) => widget.label },
      {
        subject: "界".repeat(11_000),
        candidates,
        usage,
        ai: { select },
      },
    );
    expect(select.mock.calls[0]?.[0].shortlist).toBe("a: red\nb: blue");
    expect(outcome.selected).toEqual(candidates[1]);
  });

  it("sends the shared frame, the rules, and the full rendered shortlist to the overflow model", async () => {
    const decisionPort: DecisionPort = vi.fn();
    const select = vi.fn(async () => ({
      selectedId: "  W7 ",
      confidence: "medium" as const,
      reasoning: "closer match",
    }));

    const outcome = await runAiSelection(bigSpec, {
      subject: "find the seventh",
      candidates: roster,
      usage,
      decisionPort,
      ai: { select },
    });

    expect(decisionPort).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledWith({
      rules: spec.rules,
      subject: "find the seventh",
      shortlist: roster.map((w) => `${w.id}: ${spec.renderLine(w)}`).join("\n"),
      usage,
    });
    // Case/whitespace-insensitive: the model is copying an id out of prose.
    expect(outcome).toEqual({
      selected: { id: "w7", label: "widget 7" },
      confidence: "medium",
      probability: null,
      reasoning: "closer match",
      alternatives: [],
      distribution: [],
      evaluated: true,
    });
  });

  it.each([
    { subject: "界".repeat(11_000), rules: spec.rules, label: "blue" },
    { subject: "find blue", rules: "界".repeat(11_000), label: "blue" },
    { subject: "find blue", rules: spec.rules, label: "界".repeat(11_000) },
  ])(
    "overflows a byte-heavy subject, rules, or candidate without dropping candidates",
    async ({ subject, rules, label }) => {
      const candidates = [
        { id: "a", label: "red" },
        { id: "b", label },
      ];
      const decisionPort: DecisionPort = vi.fn();
      const select = vi.fn(async () => ({
        selectedId: "b",
        confidence: "high" as const,
        reasoning: "matching candidate",
      }));

      const outcome = await runAiSelection(
        { ...spec, rules },
        {
          subject,
          candidates,
          usage,
          decisionPort,
          ai: { select },
        },
      );

      expect(outcome.selected).toEqual(candidates[1]);
      expect(outcome.probability).toBeNull();
      expect(decisionPort).not.toHaveBeenCalled();
      expect(select).toHaveBeenCalledWith({
        subject,
        rules,
        shortlist: candidates
          .map((candidate) => `${candidate.id}: ${spec.renderLine(candidate)}`)
          .join("\n"),
        usage,
      });
    },
  );

  it("resolves an invented id to null while keeping the model's reasoning", async () => {
    const outcome = await runAiSelection(bigSpec, {
      subject: "x",
      candidates: roster,
      usage,
      ai: {
        select: async () => ({
          selectedId: "ghost",
          confidence: "low",
          reasoning: "hallucinated an id",
        }),
      },
    });

    expect(outcome).toEqual({
      selected: null,
      confidence: "low",
      probability: null,
      reasoning: "hallucinated an id",
      alternatives: [],
      distribution: [],
      evaluated: true,
    });
  });
});
