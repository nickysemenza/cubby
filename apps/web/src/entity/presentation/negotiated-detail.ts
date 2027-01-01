import type {
  DetailPresentation,
  PresentationRequest,
} from "~/entity/model/read-presentation";

/** The detail operation has already parsed this optional presentation. */
export function negotiatedDetail(
  record: object | undefined,
  surface?: PresentationRequest["surface"],
): DetailPresentation | undefined {
  if (!record || !("presentation" in record)) return undefined;
  const plan = record.presentation as DetailPresentation | undefined;
  if (
    plan?.version === 1 &&
    (surface === undefined || surface === plan.surface)
  )
    return plan;
  return undefined;
}
