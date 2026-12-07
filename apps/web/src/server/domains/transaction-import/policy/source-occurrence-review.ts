import type {
  sourceOccurrence,
  sourceTransactionRecord,
} from "~/server/db/retained-tables";

type Occurrence = Pick<
  typeof sourceOccurrence.$inferSelect,
  "shortcode" | "reviewState" | "currentObservationId"
>;
type Observation = Pick<
  typeof sourceTransactionRecord.$inferSelect,
  "id" | "shortcode" | "createdAt" | "deletedAt"
>;

/**
 * How to release a source occurrence whose current observation cannot be
 * applied: its review state, its live observations, and the
 * sourceTransactionRecord field that settles it. An unknown revision order
 * needs a reviewed successor (`supersededByRowId`, which makes the successor
 * current and the occurrence ready); every other hold needs an explicit
 * `identityResolution`.
 */
export function sourceOccurrenceReview(
  occurrence: Occurrence,
  observations: readonly Observation[],
  applied?: Pick<Observation, "shortcode">,
): string {
  const live = observations
    .filter((row) => !row.deletedAt)
    .sort(
      (a, b) =>
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.shortcode.localeCompare(b.shortcode),
    );
  const codes = live.map((row) => row.shortcode).join(", ") || "none";
  const current = live.find(
    (row) => row.id === occurrence.currentObservationId,
  )?.shortcode;
  const subject = `Source occurrence ${occurrence.shortcode}`;
  if (occurrence.reviewState === "revision_order_unknown")
    return `${subject} is revision_order_unknown: observations ${codes} report different facts in an unknown order, so it has no current observation. Read them, then set supersededByRowId on the superseded observation to the one that is current.`;
  if (occurrence.reviewState !== "ready")
    return `${subject} is ${occurrence.reviewState} (current observation ${current ?? "none"}; observations ${codes}). Resolve it with an explicit identityResolution on the reviewed observation.`;
  if (!current)
    return `${subject} has no current observation (observations ${codes}). Set supersededByRowId on the superseded observation to the one that is current.`;
  return `${subject}'s current observation is ${current}${applied ? `, not ${applied.shortcode}` : ""}. Apply ${current}, or set supersededByRowId on ${current} to the observation that supersedes it.`;
}
