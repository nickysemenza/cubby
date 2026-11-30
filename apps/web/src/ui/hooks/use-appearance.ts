import { useEffect, useSyncExternalStore } from "react";
import { z } from "zod";

import { useLocalStorage } from "./use-local-storage";

// Per-browser appearance choice. `data-theme` on <html> always holds the
// resolved scheme; styles.css, brand.css and the `dark:` variant key off it.
// Hosted native workspaces ignore the stored choice and follow the system.
const appearanceKey = "cubby.appearance";
const appearanceSetting = z.enum(["system", "light", "dark"]);
export type AppearanceSetting = z.infer<typeof appearanceSetting>;
type ColorScheme = "light" | "dark";

const darkQuery = "(prefers-color-scheme: dark)";

/** Same resolution as `resolveColorScheme`, inlined into <head> so a stored
 * choice applies before first paint. */
export const appearanceScript = `(function(){var d=document.documentElement,s="system";try{if(!d.hasAttribute("data-hosted-workspace")){var v=JSON.parse(localStorage.getItem(${JSON.stringify(appearanceKey)}));if(v==="light"||v==="dark")s=v}}catch(e){}d.dataset.theme=s==="system"?(matchMedia(${JSON.stringify(darkQuery)}).matches?"dark":"light"):s})()`;

function storedSetting(): AppearanceSetting {
  if (document.documentElement.hasAttribute("data-hosted-workspace")) {
    return "system";
  }
  try {
    const raw = window.localStorage.getItem(appearanceKey);
    const parsed = appearanceSetting.safeParse(
      raw === null ? null : JSON.parse(raw),
    );
    return parsed.success ? parsed.data : "system";
  } catch {
    // SILENT: blocked storage behaves as no stored choice.
    return "system";
  }
}

function resolveColorScheme(): ColorScheme {
  const setting = storedSetting();
  if (setting !== "system") return setting;
  return window.matchMedia(darkQuery).matches ? "dark" : "light";
}

function subscribe(callback: () => void) {
  const query = window.matchMedia(darkQuery);
  const onStorage = (event: StorageEvent) => {
    if (event.key === appearanceKey) callback();
  };
  query.addEventListener("change", callback);
  window.addEventListener("storage", onStorage);
  return () => {
    query.removeEventListener("change", callback);
    window.removeEventListener("storage", onStorage);
  };
}

export function useAppearanceSetting() {
  return useLocalStorage(appearanceKey, appearanceSetting, "system");
}

/** The scheme in effect, for libraries that take a theme prop. */
export function useColorScheme(): ColorScheme {
  return useSyncExternalStore(
    subscribe,
    resolveColorScheme,
    () => "light" as const,
  );
}

/** Keeps `data-theme` current after a choice or system change. */
export function useAppearanceSync() {
  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.theme = resolveColorScheme();
    };
    apply();
    return subscribe(apply);
  }, []);
}
