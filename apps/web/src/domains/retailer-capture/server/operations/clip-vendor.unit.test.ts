import { describe, expect, it } from "vite-plus/test";

import { mailVerdict } from "./clip-vendor";

// Every date and amount here is synthetic.
const clip = { orderedAt: "2026-02-01", total: 12.5 };
const mail = (printedGrandTotal: number, orderedAt = "2026-02-01") => ({
  extraction: { candidate: { printedGrandTotal, orderedAt } },
});

describe("order Email corroboration", () => {
  it("says nothing without an Email and vouches when every one agrees", () => {
    expect(mailVerdict([], clip)).toBeNull();
    expect(
      mailVerdict(
        Array.from({ length: 10 }, () => mail(12.5)),
        clip,
      ),
    ).toBe(true);
  });

  it("treats missing evidence as neutral without masking contradictions", () => {
    const neutral = [{ extraction: null }, { extraction: { candidate: {} } }];
    expect(mailVerdict(neutral, clip)).toBeNull();
    expect(mailVerdict([...neutral, mail(12.5)], clip)).toBe(true);
    expect(mailVerdict([...neutral, mail(99)], clip)).toBe(false);
  });

  it("fails on any contradicting Email", () => {
    expect(mailVerdict([mail(12.5), mail(99)], clip)).toBe(false);
    expect(mailVerdict([mail(12.5, "2026-03-01")], clip)).toBe(false);
  });

  it("fails closed when more Emails exist than it can check", () => {
    // The query reads one past the window: an eleventh Email, agreeing or
    // not, means the window cannot prove none contradicts the receipt.
    expect(
      mailVerdict(
        Array.from({ length: 11 }, () => mail(12.5)),
        clip,
      ),
    ).toBe(false);
  });
});
