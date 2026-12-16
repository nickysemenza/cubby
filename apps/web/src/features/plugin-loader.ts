import type { Entity } from "@cubby/schemas/entity";

import { registerEntityPluginLoader } from "~/entity/plugin-registry";
import type { AnyEntityWebPlugin } from "~/entity/plugin-types";

type PluginModule = { readonly plugin: AnyEntityWebPlugin };

/**
 * Lazy per-entity web plugin loader table. Every entry is behind a dynamic
 * `import()` so importing this module (and registering the loader before SSR
 * hydration) adds zero feature plugins to the entry closure.
 */
const entityWebPluginLoaders: Partial<
  Record<Entity, () => Promise<PluginModule>>
> = {
  cookbook: () => import("./cookbook/plugin"),
  device: () => import("./device/plugin"),
  deviceInstall: () => import("./device-install/plugin"),
  email: () => import("./email/plugin"),
  expense: () => import("./expense/plugin"),
  financialAccount: () => import("./financial-account/plugin"),
  financialTransaction: () => import("./financial-transaction/plugin"),
  image: () => import("./image/plugin"),
  imageJob: () => import("./image-job/plugin"),
  ingredient: () => import("./ingredient/plugin"),
  inventory: () => import("./inventory/plugin"),
  ledgerTransfer: () => import("./ledger-transfer/plugin"),
  location: () => import("./location/plugin"),
  meal: () => import("./meal/plugin"),
  planting: () => import("./planting/plugin"),
  product: () => import("./product/plugin"),
  productCategory: () => import("./product-category/plugin"),
  project: () => import("~/domains/project/ui/plugin"),
  purchase: () => import("./purchase/plugin"),
  recipe: () => import("./recipe/plugin"),
  run: () => import("./run/plugin"),
  shipment: () => import("~/domains/shipment/ui/plugin"),
  shopOrder: () => import("./shop/plugin"),
  spendingCategory: () => import("./spending-category/plugin"),
  task: () => import("~/domains/task/ui/plugin"),
  vendor: () => import("./vendor/plugin"),
  vendorAccount: () => import("./vendor-account/plugin"),
};

async function loadEntityWebPlugin(
  entity: Entity,
): Promise<AnyEntityWebPlugin | null> {
  const load = entityWebPluginLoaders[entity];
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
