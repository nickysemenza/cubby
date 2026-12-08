import * as React from "react";

import { cn } from "cn";

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "border-input-border bg-sheet hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-ring/30 aria-invalid:ring-destructive/25 aria-invalid:border-destructive placeholder:text-muted-foreground flex field-sizing-content min-h-16 max-sm:min-h-24 w-full resize-none rounded-control border px-2.5 py-2 text-sm max-sm:text-lg transition-colors duration-(--brand-motion-fast) ease-cozy outline-none focus-visible:ring-[2px] disabled:cursor-not-allowed disabled:bg-well disabled:opacity-60 aria-invalid:ring-[2px]",
        className,
      )}
      {...props}
    />
  );
}

export { Textarea };
