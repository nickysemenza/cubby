import type { Machinery } from "@cubby/schemas/kernel/machinery";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import { admitted, rulesShipmentCarrier } from "./machinery-admission";

const EMAIL = "00000000-0000-4000-8000-00000000e001";
const OTHER_EMAIL = "00000000-0000-4000-8000-00000000e002";
const SHIPMENT = "00000000-0000-4000-8000-00000000500a";
const subject = `email:${EMAIL}`;

const recovery = (action: "readmit" | "skip") => ({
  channel: "assignment" as const,
  kind: "set" as const,
  subject: `emailState:${EMAIL}`,
  field: "importRecovery:synthetic-checksum",
  value: { action, run: "RUN-SYN1" },
});

function read(
  gap: {
    actor: Machinery["gaps"]["items"][number]["actor"];
    workClass: Machinery["gaps"]["items"][number]["workClass"];
  },
  actions: readonly object[],
): Machinery {
  return fromPartial<Machinery>({
    gaps: { items: [{ ...gap, actions: [...actions] }] },
  });
}

const offered = read({ actor: "agent", workClass: "agent_work" }, [
  { ...recovery("readmit"), label: "Return this Email to mail import" },
  { ...recovery("skip"), label: "Leave this Email unimported" },
]);

describe("machinery decision admission", () => {
  it("admits Pi and members to an offered import recovery on the Email's own scope", () => {
    for (const pi of [true, false]) {
      expect(admitted(offered, subject, recovery("readmit"), pi)).toBe(true);
      expect(admitted(offered, subject, recovery("skip"), pi)).toBe(true);
    }
  });

  it("refuses a recovery the read does not offer", () => {
    const changed = {
      ...recovery("readmit"),
      value: { action: "readmit", run: "RUN-SYN2" },
    };
    expect(admitted(offered, subject, changed, true)).toBe(false);
    expect(admitted(offered, subject, changed, false)).toBe(false);
  });

  it("refuses Pi a member hold or another Email's recovery", () => {
    const held = read({ actor: "agent", workClass: "member_hold" }, [
      recovery("readmit"),
    ]);
    expect(admitted(held, subject, recovery("readmit"), true)).toBe(false);
    expect(admitted(held, subject, recovery("readmit"), false)).toBe(true);
    expect(
      admitted(offered, `email:${OTHER_EMAIL}`, recovery("readmit"), true),
    ).toBe(false);
  });

  it("still refuses Pi other decisions off the record", () => {
    for (const elsewhere of [
      {
        channel: "assignment" as const,
        kind: "set" as const,
        subject: `emailState:${EMAIL}`,
        field: "purchaser",
        value: "LPT-SYN1",
      },
      {
        channel: "assignment" as const,
        kind: "set" as const,
        subject: "purchase:00000000-0000-4000-8000-0000000000a1",
        field: "importRecovery:synthetic-checksum",
        value: { action: "skip", run: "RUN-SYN1" },
      },
    ]) {
      const offeringElsewhere = read(
        { actor: "agent", workClass: "agent_work" },
        [elsewhere],
      );
      expect(admitted(offeringElsewhere, subject, elsewhere, true)).toBe(false);
      expect(admitted(offeringElsewhere, subject, elsewhere, false)).toBe(true);
    }
  });
});

describe("carrier rulings on a Shipment", () => {
  const shipment = `shipment:${SHIPMENT}`;
  const carrier = (kind: "set" | "none" | "release", field = "carrierId") => ({
    channel: "assignment" as const,
    kind,
    field,
    ...(kind === "set" && { value: "synthetic-carrier" }),
  });

  it("answers the carrier conflicts when the carrier is set or left unrecorded", () => {
    expect(rulesShipmentCarrier("shipment", shipment, [carrier("set")])).toBe(
      true,
    );
    expect(rulesShipmentCarrier("shipment", shipment, [carrier("none")])).toBe(
      true,
    );
    expect(
      rulesShipmentCarrier("shipment", shipment, [
        { ...carrier("set"), subject: shipment },
      ]),
    ).toBe(true);
  });

  it("leaves them to intake for a release, another field, record or subject", () => {
    expect(
      rulesShipmentCarrier("shipment", shipment, [carrier("release")]),
    ).toBe(false);
    expect(
      rulesShipmentCarrier("shipment", shipment, [
        carrier("set", "trackingNumber"),
      ]),
    ).toBe(false);
    expect(rulesShipmentCarrier("purchase", shipment, [carrier("set")])).toBe(
      false,
    );
    expect(
      rulesShipmentCarrier("shipment", shipment, [
        {
          ...carrier("set"),
          subject: "shipment:00000000-0000-4000-8000-00000000500b",
        },
      ]),
    ).toBe(false);
  });
});
