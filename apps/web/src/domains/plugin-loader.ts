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
  cookbook: () => import("~/domains/cookbook/ui/plugin"),
  device: () => import("~/domains/device/ui/plugin"),
  deviceInstall: () => import("~/domains/device-install/ui/plugin"),
  email: () => import("~/domains/email/ui/plugin"),
  expense: () => import("~/domains/expense/ui/plugin"),
  financialAccount: () => import("~/domains/financial-account/ui/plugin"),
  financialTransaction: () =>
    import("~/domains/financial-transaction/ui/plugin"),
  image: () => import("~/domains/image/ui/plugin"),
  imageJob: () => import("~/domains/image-job/ui/plugin"),
  ingredient: () => import("~/domains/ingredient/ui/plugin"),
  inventory: () => import("~/domains/inventory/ui/plugin"),
  ledgerTransfer: () => import("~/domains/ledger-transfer/ui/plugin"),
  location: () => import("~/domains/location/ui/plugin"),
  meal: () => import("~/domains/meal/ui/plugin"),
  planting: () => import("~/domains/planting/ui/plugin"),
  product: () => import("~/domains/product/ui/plugin"),
  productCategory: () => import("~/domains/product-category/ui/plugin"),
  project: () => import("~/domains/project/ui/plugin"),
  purchase: () => import("~/domains/purchase/ui/plugin"),
  recipe: () => import("~/domains/recipe/ui/plugin"),
  run: () => import("~/domains/run/ui/plugin"),
  shipment: () => import("~/domains/shipment/ui/plugin"),
  shopOrder: () => import("~/domains/shop/ui/plugin"),
  spendingCategory: () => import("~/domains/spending-category/ui/plugin"),
  task: () => import("~/domains/task/ui/plugin"),
  vendor: () => import("~/domains/vendor/ui/plugin"),
  vendorAccount: () => import("~/domains/vendor-account/ui/plugin"),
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
