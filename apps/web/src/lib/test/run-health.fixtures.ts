import type { RunHealth } from "@cubby/schemas/run-health";

export const syntheticEndedRunHealth: RunHealth = {
  verdict: "ended",
  waitingOn: null,
  heartbeatAgeS: null,
  lastProgressAgeS: null,
  lease: null,
  nextWakeAt: null,
  wakeSource: null,
  lastTool: null,
  cost: { micros: 0, tokensIn: 0, tokensOut: 0, byTier: {} },
  phases: [],
  stallReason: null,
  lastWatchdogNudgeAt: null,
  externalGate: null,
  debug: { passes: [] },
};
