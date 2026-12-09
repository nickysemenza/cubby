import { z } from "zod";

export const decisionChannel = z.enum([
  "assignment",
  "veto",
  "identity",
  "rejection",
]);
export type DecisionChannel = z.infer<typeof decisionChannel>;

export const decisionKind = z.enum([
  "set",
  "none",
  "release",
  "veto",
  "same",
  "distinct",
  "reject",
]);
export type DecisionKind = z.infer<typeof decisionKind>;

export const decisionActorKind = z.enum(["member", "agent", "system"]);
export type DecisionActorKind = z.infer<typeof decisionActorKind>;

export const answerProducer = z.enum(["model", "embedding", "image", "source"]);
export type AnswerProducer = z.infer<typeof answerProducer>;

export type ProvenanceJson = z.output<ReturnType<typeof z.json>>;
