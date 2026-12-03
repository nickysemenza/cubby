import { imageUrlSummary } from "@cubby/schemas/image-summary";
import type { HistoryState } from "@tanstack/react-router";
import { z } from "zod";

const openingIdentity = z.object({
  id: z.string(),
  title: z.string(),
  image: imageUrlSummary.nullish().catch(undefined),
  context: z.string().nullish(),
});

type OpeningIdentity = z.infer<typeof openingIdentity>;

declare module "@tanstack/react-router" {
  interface HistoryState {
    recordOpening?: OpeningIdentity;
  }
}

export function recordOpeningState(
  id: string,
  identity: Omit<OpeningIdentity, "id">,
): Pick<HistoryState, "recordOpening"> {
  return { recordOpening: { ...identity, id } };
}

/** History state carries display text only. The loader still owns the record. */
export function readRecordOpening(state: HistoryState, id: string) {
  const hint = openingIdentity.safeParse(state.recordOpening);
  return hint.success && hint.data.id === id ? hint.data : undefined;
}
