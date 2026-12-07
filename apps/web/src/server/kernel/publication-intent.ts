/**
 * Why a scope publishes (ADR 0029 sections 7 and 11). The fenced apply core
 * takes one intent and asks it each policy question by name instead of
 * combining option flags:
 *
 * - `visit`: an input-triggered run. Accepted baselines hold; a change
 *   Cubby's Drift rules leave to a member becomes a proposal.
 * - `sweep`: a member Sweep of selected records. Current rules with review
 *   intact: every held scope is proposed again from its released view.
 * - `approval`: the exact reviewed Drift plans, one per scope. The baseline
 *   gives way when the plan releases it, and a merge applies or refuses.
 */
import type { ScopeRef } from "./define";
import type { DriftPlan } from "./drift-ruling";
import { scopeId } from "./keys";

export type PublicationIntent =
  | {
      readonly kind: "visit";
      /** The owning Pass reached a member-authorized unfinished row. */
      readonly followUp?: boolean;
    }
  | { readonly kind: "sweep" }
  | {
      readonly kind: "approval";
      /** Reviewed plans by `scopeId(scope)`. */
      readonly plans: ReadonlyMap<string, DriftPlan>;
      readonly releaseBaseline: boolean;
    };

/** An input-triggered visit, or a member Sweep when `sweep` is set. */
export const visitIntent = (options: {
  sweep?: boolean;
  followUp?: boolean;
}): PublicationIntent =>
  options.sweep
    ? { kind: "sweep" }
    : { kind: "visit", ...(options.followUp ? { followUp: true } : {}) };

/** Apply reviewed Drift plans; a batch shares one baseline release. */
export const approvalIntent = (
  plans: readonly DriftPlan[],
  releaseBaseline: boolean,
): PublicationIntent => ({
  kind: "approval",
  plans: new Map(plans.map((plan) => [scopeId(plan.computed.scope), plan])),
  releaseBaseline,
});

/** Accepted baselines hold and drifted scopes are proposed, not applied. */
export const keepsBaseline = (intent: PublicationIntent) =>
  intent.kind !== "approval";

/** The derivation replaces the scope's baseline bindings. */
export const releasesBaseline = (intent: PublicationIntent) =>
  intent.kind === "approval" && intent.releaseBaseline;

/** Every computed scope is a proposal candidate, held or not. */
export const isMemberSweep = (intent: PublicationIntent) =>
  intent.kind === "sweep";

/** The reviewed plan this publication must apply exactly, if any. */
export const approvedPlan = (
  intent: PublicationIntent,
  scope: ScopeRef,
): DriftPlan | undefined =>
  intent.kind === "approval" ? intent.plans.get(scopeId(scope)) : undefined;

/** An ordinary visit computes follow-ups; a Sweep or approval does not. */
export const visitsFollowUps = (intent: PublicationIntent) =>
  intent.kind === "visit"
    ? { passFollowUp: intent.followUp === true }
    : undefined;
