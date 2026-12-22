import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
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

import { NeedsYouCard } from "./needs-you-card";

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
});
