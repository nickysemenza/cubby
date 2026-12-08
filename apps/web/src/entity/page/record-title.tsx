import type { ReactNode } from "react";

export function RecordTitle({ children }: { children: ReactNode }) {
  return (
    <h1 className="min-w-0 heading-page leading-tight break-words text-foreground-strong">
      {children}
    </h1>
  );
}
