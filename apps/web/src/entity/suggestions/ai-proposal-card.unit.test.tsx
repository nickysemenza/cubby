/**
 * The card's two promises that nothing else enforces: the keys the review
 * queue taught users work here too, and provenance is rendered rather than
 * quietly swallowed when a read path does carry it.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { formatInstant } from "~/lib/date-format";

import { AiProposalCard, AiProvenance } from "./ai-proposal-card";

const base = {
  confidence: "high" as const,
  reasoning: "The label reads DeWalt.",
  provenance: <AiProvenance />,
};

describe("AiProposalCard keyboard handling", () => {
  it("lands focus on Accept when focusActionOnMount is enabled so Enter activates it natively", () => {
    render(
      <AiProposalCard
        {...base}
        focusActionOnMount
        onAccept={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Accept" })).toHaveFocus();
  });

  it("falls back to Reject when focusActionOnMount is enabled and there is nothing to accept", () => {
    render(<AiProposalCard {...base} focusActionOnMount onDismiss={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Reject" })).toHaveFocus();
  });

  it("does not steal focus on mount by default", () => {
    render(<AiProposalCard {...base} onAccept={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Accept" })).not.toHaveFocus();
  });

  /**
   * The bug this guards: a proposal can hold a picker or a price input, and
   * Enter inside one belongs to that control. A handler on the card wrapper
   * would accept the proposal out from under a half-finished edit.
   */
  it("leaves Enter inside the proposal to the control that owns it", () => {
    const onAccept = vi.fn();
    render(
      <AiProposalCard {...base} onAccept={onAccept}>
        <input aria-label="Price" />
      </AiProposalCard>,
    );

    fireEvent.keyDown(screen.getByLabelText("Price"), { key: "Enter" });
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("is inert and legend-free with no handlers", () => {
    render(<AiProposalCard {...base} />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("AiProposalCard content", () => {
  it("always shows the reasoning, never as a tooltip", () => {
    render(<AiProposalCard {...base} />);
    const reasoning = screen.getByText("The label reads DeWalt.");
    expect(reasoning).toBeVisible();
    expect(reasoning).not.toHaveAttribute("title");
  });

  it("renders model, age and cache status when the read path carries them", () => {
    const analyzedAt = new Date(Date.now() - 3 * 60 * 60 * 1000);
    render(
      <AiProposalCard
        {...base}
        provenance={
          <AiProvenance
            model="synthetic-model"
            analyzedAt={analyzedAt}
            cacheStatus="hit"
          />
        }
      />,
    );
    const provenance = screen.getByText(/Analyzed by synthetic-model/);
    expect(provenance).toHaveTextContent(
      formatInstant(analyzedAt, "dateShortTime"),
    );
    expect(provenance).toHaveTextContent("· about 3 hours ago · cache hit");
  });

  // A surface whose response carries no provenance renders nothing rather
  // than "unknown · unknown": the slot stays required so the gap is visible
  // in the source, not so the UI prints a placeholder.
  it("renders nothing when no part of the provenance is known", () => {
    const { container } = render(<AiProvenance />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the supplied diff slot content", () => {
    render(
      <AiProposalCard
        {...base}
        diff={
          <>
            <span>Current</span>
            <span>Proposed</span>
          </>
        }
      />,
    );
    expect(screen.getByText("Current")).toBeVisible();
    expect(screen.getByText("Proposed")).toBeVisible();
  });
});
