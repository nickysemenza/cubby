import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

import type { DriftPlan } from "./drift-ruling";
import {
  approvalIntent,
  approvedPlan,
  isMemberSweep,
  keepsBaseline,
  releasesBaseline,
  visitIntent,
  visitsFollowUps,
} from "./publication-intent";

const scope = { kind: "fixture.purchase", key: "synthetic-1" };
const other = { kind: "fixture.purchase", key: "synthetic-2" };
const plan = fromPartial<DriftPlan>({ computed: { scope } });

describe("publication intents", () => {
  it("keeps the baseline and computes follow-ups on an ordinary visit", () => {
    const visit = visitIntent({});
    expect(keepsBaseline(visit)).toBe(true);
    expect(releasesBaseline(visit)).toBe(false);
    expect(isMemberSweep(visit)).toBe(false);
    expect(visitsFollowUps(visit)).toEqual({ passFollowUp: false });
    expect(visitsFollowUps(visitIntent({ followUp: true }))).toEqual({
      passFollowUp: true,
    });
  });

  it("treats a Sweep as a baseline-keeping visit without follow-ups", () => {
    const sweep = visitIntent({ sweep: true, followUp: true });
    expect(sweep).toEqual({ kind: "sweep" });
    expect(keepsBaseline(sweep)).toBe(true);
    expect(isMemberSweep(sweep)).toBe(true);
    expect(visitsFollowUps(sweep)).toBeUndefined();
  });

  it("applies exactly the reviewed plan of each approved scope", () => {
    const kept = approvalIntent([plan], false);
    expect(keepsBaseline(kept)).toBe(false);
    expect(releasesBaseline(kept)).toBe(false);
    expect(releasesBaseline(approvalIntent([plan], true))).toBe(true);
    expect(approvedPlan(kept, scope)).toBe(plan);
    expect(approvedPlan(kept, other)).toBeUndefined();
    expect(approvedPlan(visitIntent({}), scope)).toBeUndefined();
    expect(visitsFollowUps(kept)).toBeUndefined();
  });
});
