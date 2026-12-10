import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { namedActionLabel } from "./needs-you-action-label";
import { NeedsYouCard } from "./needs-you-card";
import { inlineActions } from "./needs-you-triage";

let harness: ReturnType<typeof createBrowserTestHarness>;

beforeEach(() => {
  harness = createBrowserTestHarness();
});

afterEach(() => {
  harness.dispose();
});

const base = {
  id: "00000000-0000-4000-8000-000000000001",
  clusterKey: "finance:fac-test:synthetic-shop:outflow",
  clusterCount: 1,
  createdAt: "2026-12-01T12:00:00.000Z",
  primaryRef: {
    entity: "sourceTransactionRecord",
    id: "STR-AAAA",
    label: "Synthetic row",
  },
} as const;

const multiCandidate: NeedsYouQuestionWire = {
  ...base,
  kind: "duplicate_or_conflict",
  prompt: "Is this the same charge?",
  secondaryRef: null,
  candidateRefs: [
    { entity: "financialTransaction", id: "FTX-AAA1", label: "Candidate one" },
    { entity: "financialTransaction", id: "FTX-AAA2", label: "Candidate two" },
    {
      entity: "financialTransaction",
      id: "FTX-AAA3",
      label: "Candidate three",
    },
    { entity: "financialTransaction", id: "FTX-AAA4", label: "Candidate four" },
    { entity: "financialTransaction", id: "FTX-AAA5", label: "Candidate five" },
  ],
  actions: [
    {
      id: "merge:FTX-AAA1",
      kind: "merge_same",
      label: "Same as one",
      standing: false,
    },
    {
      id: "keep_distinct",
      kind: "keep_distinct",
      label: "Keep separate",
      standing: true,
    },
  ],
};

const triage: NeedsYouQuestionWire = {
  ...base,
  kind: "triage_decision",
  prompt: "How should this row be classified?",
  secondaryRef: null,
  aiSuggestion: {
    actionId: "classify:account_transfer",
    confidence: 0.92,
    rationale: "Recurring move between two household accounts.",
    proposedRule: {
      label: "Synthetic transfers",
      match: {
        domain: "finance",
        direction: "outflow",
        field: "descriptor",
        patternKind: "contains",
        pattern: "synthetic transfer",
      },
      outcome: { domain: "finance", kind: "account_transfer" },
    },
  },
  actions: [
    {
      id: "classify:purchase",
      kind: "classify_kind",
      label: "Purchase",
      standing: false,
    },
    {
      id: "classify:account_transfer",
      kind: "classify_kind",
      label: "Transfer",
      standing: false,
    },
  ],
};

describe("NeedsYouCard", () => {
  it("shows up to three candidates and a +N more count when secondaryRef is null", () => {
    render(
      <NeedsYouCard
        item={multiCandidate}
        showClusterReview={false}
        onAnswer={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByText("vs")).toBeInTheDocument();
    for (const label of ["Candidate one", "Candidate two", "Candidate three"])
      expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText("Candidate four")).not.toBeInTheDocument();
    expect(screen.getByText("+2 more")).toBeInTheDocument();
  });

  it("leads with the AI-suggested action and shows its confidence and rationale", () => {
    const onAnswer = vi.fn();
    render(
      <NeedsYouCard
        item={triage}
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      { wrapper: harness.wrapper },
    );

    const note = screen.getByTestId("needs-you-ai-suggestion");
    expect(within(note).getByText("AI · 92%")).toBeInTheDocument();
    expect(within(note).getByText("Suggests Transfer")).toBeInTheDocument();
    expect(
      within(note).getByText("Recurring move between two household accounts."),
    ).toBeInTheDocument();
    expect(within(note).getByText("Synthetic transfers")).toBeInTheDocument();

    const buttons = screen
      .getAllByRole("button")
      .filter((button) =>
        ["Purchase", "Transfer"].includes(button.textContent),
      );
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Transfer",
      "Purchase",
    ]);
    expect(buttons[0]).toHaveAttribute("data-suggested", "true");

    fireEvent.click(buttons[0]!);
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "classify:account_transfer" }),
    );
  });
});

describe("inlineActions", () => {
  it("keeps the AI suggestion first even in a cluster that offers only standing answers", () => {
    const cluster = {
      ...triage,
      clusterCount: 4,
      actions: [
        ...triage.actions,
        { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: true },
      ],
    } satisfies NeedsYouQuestionWire;
    expect(inlineActions(cluster).map((action) => action.id)).toEqual([
      "classify:account_transfer",
      "dismiss",
    ]);
  });
});

describe("namedActionLabel", () => {
  it("names a compared record instead of its code", () => {
    expect(
      namedActionLabel("Matches PUR-AAA1", [
        { id: "PUR-AAA1", name: "Synthetic cafe" },
      ]),
    ).toBe("Matches Synthetic cafe");
  });

  it("keeps the code while the name is unknown or shared", () => {
    expect(
      namedActionLabel("Matches PUR-AAA1", [{ id: "PUR-AAA1", name: null }]),
    ).toBe("Matches PUR-AAA1");
    expect(
      namedActionLabel("Same transaction (FTX-AAA1)", [
        { id: "FTX-AAA1", name: "Synthetic cafe" },
        { id: "FTX-AAA2", name: "Synthetic cafe" },
      ]),
    ).toBe("Same transaction (Synthetic cafe · FTX-AAA1)");
  });
});
