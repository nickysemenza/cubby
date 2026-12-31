import {
  needsYouQuestionWireSchema,
  type NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { fireEvent, render, screen, within } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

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
  urgency: "missing_fact",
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

const anomaly: NeedsYouQuestionWire = {
  ...base,
  kind: "world_anomaly",
  urgency: "alert",
  prompt: "Two identical charges posted the same day.",
  primaryRef: {
    entity: "financialTransaction",
    id: "FTX-AAB1",
    label: "Synthetic gym",
  },
  secondaryRef: null,
  anomaly: {
    code: "merchant_double_bill",
    summary: "Synthetic gym billed $42.00 twice on one day.",
    amountMinor: -4200,
  },
  actions: [
    { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: false },
    {
      id: "acknowledge",
      kind: "acknowledge_alert",
      label: "Acknowledge",
      standing: false,
    },
  ],
};

const missingFact: NeedsYouQuestionWire = {
  ...base,
  kind: "triage_decision",
  prompt: "Booked as a purchase on a best guess.",
  secondaryRef: null,
  missingFact: {
    fact: "Who received the synthetic payment-app transfers",
    searchesTried: ["Emails within 3 days", "Orders at the same amount"],
    supplier: "document",
    unblocksCount: 7,
    materialityMinor: 125_000,
    suggestedDrop: "Drop the payment app's CSV export for 2026.",
  },
  actions: [
    {
      id: "upload_evidence",
      kind: "upload_evidence",
      label: "I added the evidence",
      standing: false,
    },
    { id: "dismiss", kind: "dismiss", label: "Dismiss", standing: false },
  ],
};

describe("NeedsYouCard", () => {
  it("shows a duplicate charge when its allocations prevent a merge", () => {
    const onAnswer = vi.fn();
    const item = needsYouQuestionWireSchema.parse({
      ...base,
      kind: "duplicate_or_conflict",
      prompt: "Both charges already pay for a purchase.",
      primaryRef: { entity: "financialTransaction", id: "FTX-AAA2" },
      secondaryRef: { entity: "financialTransaction", id: "FTX-AAA3" },
      actions: [
        {
          id: "distinct",
          kind: "keep_distinct",
          label: "Separate charges",
          standing: false,
        },
      ],
    });

    render(
      <NeedsYouCard
        item={item}
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      {
        wrapper: harness.wrapper,
      },
    );

    expect(screen.getByText(item.prompt)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /merge them/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Separate charges" }));
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "distinct" }),
    );
  });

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

describe("NeedsYouCard bands", () => {
  it("marks a world anomaly as an alert and leads with Acknowledge", () => {
    const onAnswer = vi.fn();
    render(
      <NeedsYouCard
        item={anomaly}
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      { wrapper: harness.wrapper },
    );

    const urgency = screen.getByTestId("needs-you-urgency");
    expect(within(urgency).getByText("Alert")).toBeInTheDocument();
    expect(within(urgency).getByText("Double bill")).toBeInTheDocument();
    const note = screen.getByTestId("needs-you-anomaly");
    expect(note).toHaveTextContent(
      "Synthetic gym billed $42.00 twice on one day.",
    );
    expect(
      screen.queryByTestId("needs-you-missing-fact"),
    ).not.toBeInTheDocument();

    const buttons = screen
      .getAllByRole("button")
      .filter((button) =>
        ["Acknowledge", "Dismiss"].includes(button.textContent),
      );
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Acknowledge",
      "Dismiss",
    ]);
    fireEvent.click(buttons[0]!);
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "acknowledge_alert" }),
    );
  });

  it("shows a missing fact quietly with its searches, stakes and suggested drop", () => {
    render(
      <NeedsYouCard
        item={missingFact}
        showClusterReview={false}
        onAnswer={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByTestId("needs-you-urgency")).toHaveTextContent(
      "Missing fact",
    );
    expect(screen.queryByText("Alert")).not.toBeInTheDocument();
    const note = screen.getByTestId("needs-you-missing-fact");
    expect(
      within(note).getByText(
        "Who received the synthetic payment-app transfers",
      ),
    ).toBeInTheDocument();
    expect(note).toHaveTextContent("$1,250");
    expect(note).toHaveTextContent("unblocks 7 records");
    expect(within(note).getByText("Emails within 3 days")).toBeInTheDocument();
    expect(
      within(note).getByText("Orders at the same amount"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("needs-you-suggested-drop")).toHaveTextContent(
      "Drop the payment app's CSV export for 2026.",
    );
  });

  it("omits the drop callout when no bulk drop is suggested", () => {
    render(
      <NeedsYouCard
        item={{
          ...missingFact,
          missingFact: { ...missingFact.missingFact!, suggestedDrop: null },
        }}
        showClusterReview={false}
        onAnswer={() => {}}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByTestId("needs-you-missing-fact")).toBeInTheDocument();
    expect(
      screen.queryByTestId("needs-you-suggested-drop"),
    ).not.toBeInTheDocument();
  });

  it("renders an overdue source reminder with only its dismiss action and no missing-fact badge", () => {
    const onAnswer = vi.fn();
    const reminder = needsYouQuestionWireSchema.parse({
      id: "00000000-0000-4000-8000-000000000099",
      clusterKey: "source-overdue:monarch",
      clusterCount: 1,
      kind: "triage_decision",
      urgency: "missing_fact",
      prompt: "Monarch has not been synced in 8 days.",
      createdAt: "2026-12-24T15:30:00.000Z",
      primaryRef: {
        entity: "transactionImport",
        id: "TIM-AAAA",
        label: "Synthetic Monarch sync",
      },
      secondaryRef: null,
      actions: [
        {
          id: "dismiss",
          kind: "dismiss",
          label: "Skip this time",
          standing: false,
        },
      ],
    });

    render(
      <NeedsYouCard
        item={reminder}
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByText("Monarch has not been synced in 8 days."),
    ).toBeInTheDocument();
    expect(screen.getByText("Synthetic Monarch sync")).toBeInTheDocument();
    expect(screen.queryByTestId("needs-you-urgency")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("needs-you-missing-fact"),
    ).not.toBeInTheDocument();

    const buttons = screen.getAllByRole("button");
    expect(buttons.map((button) => button.textContent)).toEqual([
      "Skip this time",
    ]);

    fireEvent.click(buttons[0]!);
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "dismiss",
        kind: "dismiss",
        label: "Skip this time",
      }),
    );
  });

  it("exposes all candidate groups and Keep all distinct actions on grouped duplicate-settlement cards", () => {
    const onAnswer = vi.fn();
    const grouped: NeedsYouQuestionWire = needsYouQuestionWireSchema.parse({
      ...base,
      clusterKey:
        "settlement:order-duplicates:00000000-0000-4000-8000-000000000001",
      clusterCount: 1,
      kind: "duplicate_or_conflict",
      prompt: "Synthetic order has competing candidate bank lumps.",
      primaryRef: { entity: "purchase", id: "PUR-AA22", label: "Order" },
      secondaryRef: null,
      candidateRefs: [
        { entity: "purchase", id: "PUR-BB22", label: "Lump A" },
        { entity: "purchase", id: "PUR-BB23", label: "Lump B" },
      ],
      actions: [
        {
          id: "receipt",
          kind: "upload_evidence",
          label: "Retrieve final receipt",
          standing: false,
        },
        {
          id: "reconcile:a",
          kind: "merge_same",
          label: "Reconcile with PUR-BB22",
          standing: false,
        },
        {
          id: "reconcile:b",
          kind: "merge_same",
          label: "Reconcile with PUR-BB23",
          standing: false,
        },
        {
          id: "distinct:a",
          kind: "keep_distinct",
          label: "Keep PUR-BB22 distinct",
          standing: false,
        },
        {
          id: "distinct:all",
          kind: "keep_distinct",
          label: "Keep all distinct",
          standing: false,
        },
      ],
    });

    render(
      <NeedsYouCard item={grouped} showClusterReview onAnswer={onAnswer} />,
      { wrapper: harness.wrapper },
    );

    expect(
      screen.getByRole("button", { name: "Retrieve final receipt" }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: /Reconcile with/u }),
    ).toHaveLength(2);
    expect(
      screen.getAllByRole("button", { name: /Keep .* distinct/u }),
    ).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Keep all distinct" }));
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "distinct:all" }),
    );
  });

  it("keeps payment-choice buttons neutral when unrankedActions is true", () => {
    const onAnswer = vi.fn();
    const unranked: NeedsYouQuestionWire = needsYouQuestionWireSchema.parse({
      ...base,
      clusterKey:
        "settlement:order-duplicates:00000000-0000-4000-8000-000000000002",
      clusterCount: 1,
      kind: "duplicate_or_conflict",
      urgency: "missing_fact",
      unrankedActions: true,
      prompt: "Which charge paid Synthetic Store order SYNTH-1?",
      primaryRef: { entity: "purchase", id: "PUR-AA22", label: "Order" },
      secondaryRef: null,
      candidateRefs: [
        { entity: "purchase", id: "PUR-BB22", label: "Charge A" },
        { entity: "purchase", id: "PUR-BB23", label: "Charge B" },
      ],
      actions: [
        {
          id: "reconcile:a",
          kind: "merge_same",
          label: "Paid by $20.00 on 2026-08-18",
          standing: false,
        },
        {
          id: "reconcile:b",
          kind: "merge_same",
          label: "Paid by $20.00 on 2026-08-20",
          standing: false,
        },
        {
          id: "distinct:all",
          kind: "keep_distinct",
          label: "None of these",
          standing: false,
        },
      ],
    });

    render(
      <NeedsYouCard
        item={unranked}
        primary
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      { wrapper: harness.wrapper },
    );

    const firstButton = screen.getByRole("button", {
      name: "Paid by $20.00 on 2026-08-18",
    });
    expect(firstButton.className).not.toContain("bg-primary");
  });
});

describe("inlineActions", () => {
  it("offers an alert cluster Acknowledge first and Dismiss inline", () => {
    expect(
      inlineActions({ ...anomaly, clusterCount: 3 }).map(
        (action) => action.kind,
      ),
    ).toEqual(["acknowledge_alert", "dismiss"]);
  });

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

  it("renders a vendor_sender card with Email and Vendor pills and never offers inline actions on a multi-card cluster", () => {
    const onAnswer = vi.fn();
    const vendorSender: NeedsYouQuestionWire = {
      ...base,
      kind: "vendor_sender",
      clusterKey: "vendor_sender",
      clusterCount: 1,
      prompt:
        "Confirm from@notifications.synth-sport.example as a sender for Synthetic Sporting Goods?",
      primaryRef: {
        entity: "email",
        id: "EML-AAA1",
        label: "Your order #1001",
      },
      secondaryRef: {
        entity: "vendor",
        id: "VEN-AAA1",
        label: "Synthetic Sporting Goods",
      },
      senderAddress: "from@notifications.synth-sport.example",
      actions: [
        {
          id: "confirm_vendor_sender:v1",
          kind: "confirm_vendor_sender",
          label: "Confirm sender for Synthetic Sporting Goods",
          standing: true,
        },
        {
          id: "dismiss_vendor_sender:v1",
          kind: "dismiss",
          label: "Not this vendor",
          standing: false,
        },
      ],
    };

    expect(inlineActions({ ...vendorSender, clusterCount: 3 })).toEqual([]);

    render(
      <NeedsYouCard
        item={vendorSender}
        showClusterReview={false}
        onAnswer={onAnswer}
      />,
      { wrapper: harness.wrapper },
    );

    expect(screen.getByTestId("needs-you-sender-address")).toHaveTextContent(
      "from@notifications.synth-sport.example",
    );
    expect(screen.getByText("Your order #1001")).toBeInTheDocument();
    expect(screen.getByText("Synthetic Sporting Goods")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "Confirm sender for Synthetic Sporting Goods",
      }),
    );
    expect(onAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "confirm_vendor_sender:v1" }),
    );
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
