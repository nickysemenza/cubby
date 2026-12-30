/* oxlint-disable unicorn/require-post-message-target-origin -- Dedicated workers do not accept a Window target origin. */

import {
  graphMapLayoutInputSchema,
  graphMapLayoutOutputSchema,
  placeGraphMap,
} from "./graph-map-layout";

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  const input = graphMapLayoutInputSchema.parse(event.data);
  const output = graphMapLayoutOutputSchema.parse(placeGraphMap(input));
  self.postMessage(output);
});
