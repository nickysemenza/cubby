import { cn } from "cn";
import type { ReactNode } from "react";

export function RecordTitle({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <h1
      title={typeof children === "string" ? children : undefined}
      className={cn(
        "min-w-0 heading-page leading-tight break-words text-foreground-strong",
        className,
      )}
    >
      {children}
    </h1>
  );
}
