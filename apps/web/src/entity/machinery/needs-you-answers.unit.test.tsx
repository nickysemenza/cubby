import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import { NeedsYouCard } from "./needs-you-card";
import { useNeedsYouDecision } from "./needs-you-triage";

type Question = Extract<NeedsYouQuestionWire, { kind: "triage_decision" }>;
type NeedsYouPart = NonNullable<Question["parts"]>[number];

let harness: ReturnType<typeof createBrowserTestHarness>;
beforeEach(() => {
  harness = createBrowserTestHarness();
});
afterEach(() => {
  harness.dispose();
});

const part = (key: string, title: string, reason: string): NeedsYouPart => ({
  title,
  reason,
  choices: [
    {
      id: `${key}.use`,
      label: `Use ${title}`,
      product: { entity: "product", id: `PRD-AAA${key}`, label: title },
    },
    { id: `${key}.create`, label: "Add it as a new Product" },
    { id: `${key}.leave`, label: "Leave it without a Product" },
  ],
});
const mug = part("2", "Pine mug", "The page shows two sizes near this item.");
const tray = part("3", "Oak tray", "Several Products could be this item.");

const question = (parts: NeedsYouPart[]): NeedsYouQuestionWire => ({
  id: "00000000-0000-4000-8000-000000000001",
  clusterKey: "repair:synthetic",
  clusterCount: 1,
  createdAt: "2026-12-01T12:00:00.000Z",
  urgency: "missing_fact",
  kind: "triage_decision",
  prompt: "Cubby could not decide 2 things about this purchase",
  primaryRef: { entity: "purchase", id: "PUR-AAA2", label: "Synthetic order" },
  secondaryRef: null,
  parts,
  actions: parts.flatMap(({ choices }) =>
    choices.map(({ id, label }) => ({
      id,
      kind: "repair_choice" as const,
      label,
      standing: false,
    })),
  ),
});

const card = (
  parts: NeedsYouPart[],
  onAnswer: Parameters<typeof NeedsYouCard>[0]["onAnswer"],
) => (
  <NeedsYouCard item={question(parts)} pending={false} onAnswer={onAnswer} />
);
const button = (name: string | RegExp) => screen.getByRole("button", { name });

describe("a repair question", () => {
  it("answers one item with one tap, and says why it asks", () => {
    const onAnswer = vi.fn();
    render(card([mug], onAnswer), { wrapper: harness.wrapper });
    expect(screen.getByText(mug.reason)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Save/u })).toBeNull();
    fireEvent.click(button("Use Pine mug"));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ id: "2.use" }, [
      "2.use",
    ]);
  });

  it("saves several items at once, and keeps the other picks after a change", () => {
    const onAnswer = vi.fn();
    const { rerender } = render(card([mug, tray], onAnswer), {
      wrapper: harness.wrapper,
    });
    expect(button("Save answers")).toBeDisabled();
    const within2 = within(screen.getByRole("group", { name: "Oak tray" }));
    fireEvent.click(button("Use Pine mug"));
    fireEvent.click(
      within2.getByRole("button", { name: "Add it as a new Product" }),
    );
    // One answer for each item: the second replaces the first.
    fireEvent.click(
      within2.getByRole("button", { name: "Leave it without a Product" }),
    );
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.click(button("Save 2 answers"));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith({ id: "2.use" }, [
      "2.use",
      "3.leave",
    ]);

    // The save was refused, and the mug is asked about on new evidence.
    rerender(
      card([part("4", "Pine mug", "The page changed."), tray], onAnswer),
    );
    expect(button("Use Pine mug")).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button("Save 1 answer"));
    expect(onAnswer).toHaveBeenLastCalledWith({ id: "3.leave" }, ["3.leave"]);
  });

  it("stays when a Run asked about another item meanwhile", async () => {
    const decide = vi.fn();
    const restore = overrideOperationDispatch(async (operation) => {
      if (operation !== "machinery.decide") throw new Error(operation);
      decide();
      return {
        ok: true,
        data: { questionId: question([mug]).id, actionId: "2.use" },
      };
    });
    function Questions({ parts }: { parts: NeedsYouPart[] }) {
      const { answered, apply, pendingKey } = useNeedsYouDecision();
      const item = question(parts);
      return answered.has(item.id) ? null : (
        <NeedsYouCard
          item={item}
          pending={pendingKey === item.id}
          onAnswer={(...answer) => apply(item, ...answer)}
        />
      );
    }
    const { rerender } = render(<Questions parts={[mug]} />, {
      wrapper: harness.wrapper,
    });
    fireEvent.click(button("Use Pine mug"));
    await waitFor(() => expect(decide).toHaveBeenCalledOnce());
    rerender(<Questions parts={[tray]} />);
    await waitFor(() => expect(button("Use Oak tray")).toBeEnabled());
    restore();
  });
});
