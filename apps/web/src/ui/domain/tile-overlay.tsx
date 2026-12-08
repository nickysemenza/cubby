import type { ComponentProps } from "react";

import { RemoveButton } from "~/ui/forms/remove-button";

export function TileOverlay({
  count,
  remove,
}: {
  count?: number;
  remove?: ComponentProps<typeof RemoveButton>;
}) {
  return (
    <>
      {count != null && count > 0 && (
        <span className="absolute end-1.5 bottom-1.5 rounded-chip bg-black/65 px-1.5 py-0.5 font-mono text-2xs leading-none font-medium text-white tabular-nums backdrop-blur-[2px]">
          +{count}
        </span>
      )}
      {remove && (
        <RemoveButton
          {...remove}
          // A solid bordered plate so the button holds on a light photo too.
          className="absolute end-1 top-1 z-20 border border-hairline-strong bg-sheet/95 text-foreground shadow-overlay hover:bg-sheet"
        />
      )}
    </>
  );
}
