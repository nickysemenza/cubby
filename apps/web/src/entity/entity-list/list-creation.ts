import { createContext, useContext, useEffect } from "react";

import type { ListPresentation } from "~/entity/model/read-presentation";

export const ListCreationContext = createContext<{
  allowed: boolean;
  report: (allowed: boolean) => void;
} | null>(null);

export function useReportListCreation(
  ready: boolean,
  presentation: ListPresentation | undefined,
) {
  const report = useContext(ListCreationContext)?.report;
  const allowed = ready && (presentation?.actions.includes("create") ?? true);
  useEffect(() => {
    report?.(allowed);
    return () => report?.(true);
  }, [allowed, report]);
  return allowed;
}
