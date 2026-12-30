import { cn } from "cn";
import type * as React from "react";

import { type StackVariants, stackVariants } from "~/ui/surfaces/layouts";

interface StackProps extends React.HTMLAttributes<HTMLElement>, StackVariants {
  /** Render as a different element (e.g. "ul", "section", "button"). */
  as?: React.ElementType;
  /** Forwarded when `as="button"`. */
  type?: "button" | "submit" | "reset";
  /** Forwarded when `as="button"`/`as="fieldset"`. */
  disabled?: boolean;
  ref?: React.Ref<HTMLElement>;
}

/** Vertical flex stack using the shared stackVariants geometry. */
export const Stack = ({
  as: Comp = "div",
  className,
  gap,
  ref,
  ...props
}: StackProps) => {
  return (
    <Comp
      className={cn(stackVariants({ gap }), className)}
      ref={ref}
      {...props}
    />
  );
};

Stack.displayName = "Stack";
