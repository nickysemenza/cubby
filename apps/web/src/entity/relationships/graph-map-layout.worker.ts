import {
  graphMapLayoutInputSchema,
  graphMapLayoutOutputSchema,
  placeGraphMap,
} from "./graph-map-layout";

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const parsed = graphMapLayoutInputSchema.safeParse(event.data);
  if (!parsed.success) return;
  const output = placeGraphMap(parsed.data);
  const verified = graphMapLayoutOutputSchema.safeParse(output);
  if (verified.success) {
    self.postMessage(verified.data, { transfer: [] });
  }
});
