import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { removeMemberCorrection } from "./product-group-model";

const member = (id: string) => ({ id: testShortcode("product", id) });

describe("removeMemberCorrection", () => {
  it("targets another member against the Product being viewed", () => {
    const current = member("PRD-CURR");
    const other = member("PRD-OTHR");
    expect(
      removeMemberCorrection(current.id, other.id, [current, other]),
    ).toEqual({
      id: other.id,
      correction: { kind: "not_with", productId: current.id },
    });
  });

  it("targets the current Product against its first peer when removing itself", () => {
    const current = member("PRD-CURR");
    const peer = member("PRD-PEER");
    expect(
      removeMemberCorrection(current.id, current.id, [current, peer]),
    ).toEqual({
      id: current.id,
      correction: { kind: "not_with", productId: peer.id },
    });
  });
});
