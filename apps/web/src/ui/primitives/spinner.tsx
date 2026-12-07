import { cn } from "cn";
import { CircleNotchIcon } from "@phosphor-icons/react/dist/csr/CircleNotch";

const sizeClasses = {
  sm: "size-3",
  default: "size-4",
  md: "size-6",
  lg: "size-8",
} as const;

type SpinnerSize = keyof typeof sizeClasses;

interface SpinnerProps extends Omit<React.ComponentProps<"svg">, "size"> {
  size?: SpinnerSize;
}

/**
 * Decorative by default: the surrounding text ("Saving…", `LoadingLine`'s
 * label) is what assistive technology reads, so a spinner beside it must not
 * announce a second "Loading". A spinner standing alone passes `aria-label`
 * and becomes its own status.
 */
function Spinner({ className, size = "default", ...props }: SpinnerProps) {
  const labelled = props["aria-label"] !== undefined;
  return (
    <CircleNotchIcon
      data-slot="spinner"
      {...(labelled ? { role: "status" } : { "aria-hidden": true })}
      className={cn("animate-spin", sizeClasses[size], className)}
      {...props}
    />
  );
}

export { Spinner };
