import tokens from "@cubby/design-tokens/tokens.json";
import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
} from "react";
import { z } from "zod";

import { useLocalStorage } from "./use-local-storage";

// Per-browser appearance choice. `data-theme` on <html> always holds the
// resolved scheme; styles.css, brand.css and the `dark:` variant key off it.
// Hosted native workspaces ignore the stored choice and follow the system.
const appearanceKey = "cubby.appearance";
const appearanceSetting = z.enum(["system", "light", "dark"]);
export type AppearanceSetting = z.infer<typeof appearanceSetting>;
type ColorScheme = "light" | "dark";
const hostedSelector = "[data-hosted-workspace],[data-hosted-records]";

export const ColorSchemeOverrideContext = createContext<ColorScheme | null>(
  null,
);
export const ColorSchemeOverrideProvider = ColorSchemeOverrideContext.Provider;

const darkQuery = "(prefers-color-scheme: dark)";

/** Browser chrome tint per scheme: the web canvas (`--brand-canvas`). */
const themeColors = tokens.colors.canvas;

// The browser chrome tint follows the resolved scheme. Route `head` meta
// cannot carry it: TanStack keeps one meta per name, so a light/dark media
// pair renders only one of them.
const chromeMetaAttribute = "data-appearance-theme-color";

/** Same resolution as `applyAppearance`, inlined into <head> so a stored
 * choice applies before first paint. */
export const appearanceScript = `(function(){var d=document.documentElement,s="system";try{if(!d.matches(${JSON.stringify(hostedSelector)})){var v=JSON.parse(localStorage.getItem(${JSON.stringify(appearanceKey)}));if(v==="light"||v==="dark")s=v}}catch(e){}var r=s==="system"?(matchMedia(${JSON.stringify(darkQuery)}).matches?"dark":"light"):s;d.dataset.theme=r;var m=document.createElement("meta");m.name="theme-color";m.setAttribute(${JSON.stringify(chromeMetaAttribute)},"");m.content=${JSON.stringify(themeColors)}[r];document.head.appendChild(m)})()`;

function storedSetting(): AppearanceSetting {
  if (document.documentElement.matches(hostedSelector)) {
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
    if (event.key === appearanceKey || event.key === null) callback();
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
  const override = useContext(ColorSchemeOverrideContext);
  const scheme = useSyncExternalStore(
    subscribe,
    resolveColorScheme,
    () => "light" as const,
  );
  return override ?? scheme;
}

function suppressTransitionsForFrame() {
  const style = document.createElement("style");
  style.textContent =
    "*, *::before, *::after { transition: none !important; animation: none !important; }";
  document.head.append(style);
  // Force a synchronous layout flush so the transition-disabling style takes effect before theme changes.
  document.documentElement.getBoundingClientRect();
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      style.remove();
    });
  });
}

function applyAppearance() {
  const scheme = resolveColorScheme();
  const previous = document.documentElement.dataset.theme;
  if (previous && previous !== scheme) {
    suppressTransitionsForFrame();
  }
  document.documentElement.dataset.theme = scheme;
  let meta = document.head.querySelector<HTMLMetaElement>(
    `meta[${chromeMetaAttribute}]`,
  );
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.setAttribute(chromeMetaAttribute, "");
    document.head.append(meta);
  }
  meta.content = themeColors[scheme];
}

/** Keeps `data-theme` and the chrome tint current after a choice or system
 * change. */
export function useAppearanceSync() {
  useEffect(() => {
    applyAppearance();
    return subscribe(applyAppearance);
  }, []);
}
