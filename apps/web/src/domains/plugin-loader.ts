import type { Entity } from "@cubby/schemas/entity";

import { registerEntityPluginLoader } from "~/entity/plugin-registry";
import type { AnyEntityWebPlugin } from "~/entity/plugin-types";

type PluginModule = { readonly plugin: AnyEntityWebPlugin };

const plugins = import.meta.glob<PluginModule>("./*/ui/plugin.tsx");

async function loadEntityWebPlugin(
  entity: Entity,
): Promise<AnyEntityWebPlugin | null> {
  const domain =
    entity === "shopOrder"
      ? "shop"
      : entity.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`);
  const load = plugins[`./${domain}/ui/plugin.tsx`];
  if (!load) return null;
  const { plugin } = await load();
  return plugin;
}

let registered = false;

/** Idempotent registration so both entry-level SSR hydration and `installFeatures()` can call it. */
export function registerFeaturePluginLoader(): void {
  if (registered) return;
  registered = true;
  registerEntityPluginLoader(loadEntityWebPlugin);
}

registerFeaturePluginLoader();
