import { providerGateState } from "@cubby/schemas/provider-gate";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { calendarInspectionToGate } from "./provider-gate/read-all";

describe("Unified ProviderGateState contract across all DOs", () => {
  it("returns valid ProviderGateState from Shop, AI Gateway, ProviderGate, and CalendarFeed", async () => {
    const id = crypto.randomUUID();
    const shopGate = await env.SHOP_ACCOUNT.getByName(id).providerGateState(
      `shop:${id}`,
      "Shop · Synthetic",
    );
    expect(providerGateState.parse(shopGate)).toMatchObject({
      gateKey: `shop:${id}`,
      provider: "shop",
      label: "Shop · Synthetic",
      connected: false,
      status: "disconnected",
    });

    const aiGate = await env.AI_GATEWAY_EGRESS.getByName(
      `gw-${id}`,
    ).providerGateState();
    expect(providerGateState.parse(aiGate)).toMatchObject({
      gateKey: "ai:gateway",
      provider: "ai",
      connected: true,
      status: "open",
    });

    const gmailKey = `gmail:${id}`;
    const gmailDo = env.PROVIDER_GATE.getByName(gmailKey);
    await gmailDo.configure({
      gateKey: gmailKey,
      provider: "gmail",
      label: "Gmail · Synthetic",
      connected: true,
    });
    const gmailGate = await gmailDo.gateState();
    expect(providerGateState.parse(gmailGate)).toMatchObject({
      gateKey: gmailKey,
      provider: "gmail",
      status: "open",
    });

    const calGate = calendarInspectionToGate(null);
    expect(providerGateState.parse(calGate)).toMatchObject({
      gateKey: "caldav:household",
      provider: "caldav",
      status: "disconnected",
    });
  });
});
