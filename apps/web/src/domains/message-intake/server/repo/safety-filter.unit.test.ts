import vectors from "@cubby/schemas/golden-vectors/message-privacy.json";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyMessage,
  hasDeliveryCue,
  isAutomatedSender,
  isVerificationCodeText,
  messageIntakeRules,
} from "./safety-filter";

describe("message intake safety filter", () => {
  it.each(vectors.cases)(
    "applies the privacy filter to $text",
    ({ text, blocked }) => {
      expect(isVerificationCodeText(text)).toBe(blocked);
      expect(classifyMessage(text)).toEqual({
        kind: blocked ? "verification_code" : "shipment",
      });
    },
  );

  it("keeps locker, pickup and access codes", () => {
    const text = "Your Amazon package is in locker 14. Pickup code 4821.";
    expect(isVerificationCodeText(text)).toBe(false);
    expect(classifyMessage(text)).toEqual({ kind: "shipment" });
    expect(isVerificationCodeText("Use access code 7712 at the gate.")).toBe(
      false,
    );
  });

  it("treats shortcodes and business agents as automated", () => {
    expect(isAutomatedSender("12345")).toBe(true);
    expect(isAutomatedSender("synthetic-agent@rbm.goog")).toBe(true);
    expect(isAutomatedSender("urn:biz:synthetic")).toBe(true);
    expect(isAutomatedSender("+15555550100")).toBe(false);
    expect(isAutomatedSender("Synthetic Friend")).toBe(false);
    expect(isAutomatedSender("Mom")).toBe(false);
  });

  it("routes Toast links to receipts unless the hint says shipment", () => {
    const text = "Thanks! https://www.toasttab.com/receipts/synthetic-token-1";
    expect(classifyMessage(text)).toEqual({ kind: "receipt" });
    expect(classifyMessage(text, "receipt")).toEqual({ kind: "receipt" });
    expect(classifyMessage(text, "shipment")).toEqual({ kind: "shipment" });
    expect(classifyMessage("Lunch at noon?", "receipt")).toEqual({
      kind: "none",
    });
  });

  it("ignores texts with no cue and gates the model on delivery wording", () => {
    expect(classifyMessage("Lunch at noon?")).toEqual({ kind: "none" });
    expect(hasDeliveryCue("Walmart weekly deals inside")).toBe(false);
    expect(hasDeliveryCue("Your Walmart order was delivered")).toBe(true);
  });

  it("ignores delivery texts that never name a package", () => {
    for (const text of [
      "Your Whole Foods order for 9:00 AM - 10:00 AM is out for delivery. https://a.co/d/synthetic",
      "Safeway: Your order was delivered at 8:31AM.",
      "Your Amazon order has been delivered. https://a.co/d/synthetic",
    ])
      expect(classifyMessage(text)).toEqual({ kind: "none" });
    expect(
      classifyMessage("Your Amazon package from Synthetic Co was delivered."),
    ).toEqual({ kind: "shipment" });
  });

  it("keeps delivery texts with a tracking number even when they match untrackable patterns", () => {
    expect(
      classifyMessage(
        "UPS: Your package 1Z999AA10123456784 from Thrive Grocery Co was delivered.",
      ),
    ).toEqual({ kind: "shipment" });
    expect(
      classifyMessage(
        "Your Amazon order has been delivered. Tracking 1Z999AA10123456784.",
      ),
    ).toEqual({ kind: "shipment" });
  });

  it("publishes compilable rules for the phone", () => {
    const rules = messageIntakeRules();
    expect(rules.automatedSenderMaxLength).toBe(8);
    for (const pattern of [
      ...rules.cues.map((cue) => cue.pattern),
      ...rules.otpDenyPatterns,
      ...rules.otpAllowPatterns,
    ])
      expect(() => new RegExp(pattern, "iu")).not.toThrow();
  });
});
