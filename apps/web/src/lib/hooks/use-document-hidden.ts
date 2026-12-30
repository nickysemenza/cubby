import { useSyncExternalStore } from "react";

function subscribeDocumentHidden(onChange: () => void) {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

export function useDocumentHidden() {
  return useSyncExternalStore(
    subscribeDocumentHidden,
    () =>
      typeof document !== "undefined" && document.visibilityState === "hidden",
    () => false,
  );
}
