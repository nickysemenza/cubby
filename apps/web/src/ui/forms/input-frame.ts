/**
 * The one frame every composite input draws: a stepper, a picker trigger, a
 * prefixed amount, a chips field. The frame owns the border, hover, focus ring,
 * invalid and disabled states so the inner `<input>` stays borderless.
 *
 * Pair it with `data-composite-input=""` on the same element: `styles.css`
 * then skips its global `input:focus-visible` ring on the inner input, so a
 * focused field draws one ring (the frame's) instead of two.
 */
export const inputFrameClassName =
  "rounded-control border border-input-border bg-sheet transition-colors duration-(--brand-motion-fast) ease-cozy hover:border-input-border-hover focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30 max-sm:min-h-11 max-sm:text-lg disabled:bg-well has-disabled:bg-well aria-invalid:border-destructive has-aria-invalid:border-destructive";

/** Spread on the element that carries `inputFrameClassName`. */
export const compositeInputProps = { "data-composite-input": "" } as const;
