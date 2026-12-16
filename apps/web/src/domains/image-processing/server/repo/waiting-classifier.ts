import {
  executionWaitReason,
  type WorkWaitingOnReason,
} from "@cubby/schemas/execution";

type Facts = {
  leased: boolean;
  waitReason: string | null;
  later: boolean;
  deviceLane: boolean;
};

type Condition = "leased" | "funding" | "deviceWait" | "later" | "deviceLane";
type Rule = { reason: WorkWaitingOnReason; all: readonly Condition[] };

const rules: readonly Rule[] = [
  { reason: "leased", all: ["leased"] },
  { reason: "waiting_funding", all: ["funding"] },
  { reason: "waiting_device", all: ["deviceWait", "later", "deviceLane"] },
  { reason: "blocked", all: ["deviceWait", "later"] },
  { reason: "backing_off", all: ["later"] },
  { reason: "waiting_device", all: ["deviceLane"] },
];

const factsOf = (f: Facts) => ({
  leased: f.leased,
  funding: f.waitReason === executionWaitReason.enum.ai_funding_window,
  deviceWait: f.waitReason === executionWaitReason.enum.device,
  later: f.later,
  deviceLane: f.deviceLane,
});

export const classifyWaiting = (facts: Facts): WorkWaitingOnReason =>
  rules.find((rule) => rule.all.every((condition) => factsOf(facts)[condition]))
    ?.reason ?? "due";
