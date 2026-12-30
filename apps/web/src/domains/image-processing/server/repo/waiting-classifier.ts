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

export const classifyWaiting = (facts: Facts): WorkWaitingOnReason => {
  if (facts.leased) return "leased";
  if (facts.waitReason === executionWaitReason.enum.ai_funding_window)
    return "waiting_funding";
  if (facts.later && facts.waitReason === executionWaitReason.enum.device)
    return facts.deviceLane ? "waiting_device" : "blocked";
  if (facts.later) return "backing_off";
  if (facts.deviceLane) return "waiting_device";
  return "due";
};
