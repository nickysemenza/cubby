import { quietHoursEnd } from "~/lib/household-date";

type QuietHoursMeta = {
  nightMode?: boolean;
  quietHoursActive?: boolean;
  quietHoursUntil?: string | null;
};

export function resolveQuietHoursState(
  meta: QuietHoursMeta | null | undefined,
  now: number,
) {
  const clientQuietHoursUntil = quietHoursEnd(new Date(now));
  return {
    quietHoursActive: Boolean(
      meta?.nightMode || meta?.quietHoursActive || clientQuietHoursUntil,
    ),
    effectiveQuietHoursUntil:
      meta?.quietHoursUntil ?? clientQuietHoursUntil?.toISOString() ?? null,
  };
}
