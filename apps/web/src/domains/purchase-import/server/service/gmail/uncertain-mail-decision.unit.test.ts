import { describe, expect, it } from "vite-plus/test";

import { decideUncertainMail } from "./uncertain-mail-decision";

const related =
  (evidence: { kind: "confirmation" | "order_id"; quote: string }[]) =>
  async () => ({
    relevance: "related" as const,
    kind: "order" as const,
    evidence,
  });

describe("decideUncertainMail quote proofs", () => {
  it("accepts a quote that appears more than once and pins the first occurrence", async () => {
    const body =
      "Order #SYN-1001 confirmed.\nThanks for your order.\nReference: Order #SYN-1001";
    const decision = await decideUncertainMail(
      body,
      related([
        { kind: "confirmation", quote: "Order #SYN-1001 confirmed." },
        { kind: "order_id", quote: "#SYN-1001" },
      ]),
    );
    expect(decision).toEqual({
      disposition: "classified",
      relevance: "related",
      kind: "order",
      evidence: [
        { kind: "confirmation", start: 0, end: 26 },
        { kind: "order_id", start: 6, end: 15 },
      ],
    });
  });

  it("matches curly quotes and folded whitespace back to the original span", async () => {
    const body = "Hi there,\n\nWe’ve   received\nyour order. Total $12.00";
    const decision = await decideUncertainMail(
      body,
      related([{ kind: "confirmation", quote: "We've received your order." }]),
    );
    expect(decision).toMatchObject({ disposition: "classified" });
    if (decision.disposition !== "classified") return;
    const [span] = decision.evidence;
    expect(span && body.slice(span.start, span.end)).toBe(
      "We’ve   received\nyour order.",
    );
  });

  it("still rejects quotes that are not in the original", async () => {
    await expect(
      decideUncertainMail(
        "Browse the spring catalog. Nothing was purchased.",
        related([
          { kind: "confirmation", quote: "Your order has been placed." },
        ]),
      ),
    ).resolves.toEqual({
      disposition: "exception",
      reason: "invalid_evidence",
    });
  });

  it("rejects empty quotes even when whitespace folds to nothing", async () => {
    await expect(
      decideUncertainMail(
        "Order confirmed.",
        related([{ kind: "confirmation", quote: "  \n" }]),
      ),
    ).resolves.toEqual({
      disposition: "exception",
      reason: "invalid_evidence",
    });
  });
});
