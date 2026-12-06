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
        <span className="absolute right-1.5 bottom-1.5 rounded-sm bg-black/65 px-1.5 py-0.5 font-mono text-2xs leading-none font-medium text-white tabular-nums backdrop-blur-[2px]">
          +{count}
        </span>
      )}
      {remove && (
        <RemoveButton
          {...remove}
          className="absolute top-1 right-1 z-20 bg-background text-muted-foreground"
        />
      )}
    </>
  );
}
