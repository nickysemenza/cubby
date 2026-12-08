import * as React from "react";
import { Input as InputPrimitive } from "@base-ui/react/input";

import { cn } from "cn";

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "bg-sheet border-input-border hover:border-input-border-hover focus-visible:border-ring focus-visible:ring-ring/30 aria-invalid:ring-destructive/25 aria-invalid:border-destructive file:text-foreground placeholder:text-muted-foreground h-(--input-height) max-sm:h-11 w-full min-w-0 rounded-control border px-2.5 py-1 text-sm max-sm:text-lg transition-colors duration-(--brand-motion-fast) ease-cozy outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-xs/relaxed file:font-medium focus-visible:ring-[2px] disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-well disabled:opacity-60 aria-invalid:ring-[2px]",
        className,
      )}
      {...props}
    />
  );
}

export { Input };
