import { z } from "zod";

import { registerSeedWasm } from "../scenarios/seed-wasm";
import { seedFixturePack } from "./fixture-pack";

const LOCAL_FIXTURE_PACKS = [
  "core",
  "recipes",
  "demo-household",
  "images",
  "purchase",
  "garden",
  "calendar",
  "problems",
  "runs",
  "performance",
  "performance-production",
] as const;
export const devFixturePackSchema = z.enum(LOCAL_FIXTURE_PACKS);
export type LocalFixturePack = (typeof LOCAL_FIXTURE_PACKS)[number];

/** Seed an opt-in pack from Node, forwarding publications to the running Worker. The core corpus
 * seeds inside the dev Worker through `POST /__dev/seed`. */
export async function seedDevDatabase(options: {
  databaseUrl: string;
  baseURL: string;
  pack: Exclude<LocalFixturePack, "core">;
}): Promise<void> {
  const base = new URL(options.baseURL);
  if (!["localhost", "127.0.0.1"].includes(base.hostname)) {
    throw new Error(
      "Local fixtures require an already-running localhost auth runtime",
    );
  }
  const hooks = registerSeedWasm();
  await seedFixturePack(
    options.databaseUrl,
    options.pack,
    (path, body) =>
      fetch(new URL(path, options.baseURL), {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base.origin },
        body: JSON.stringify(body),
      }),
    async () => {
      const [
        { buildScenarioDatabase },
        { installScenarioBackgroundQueue },
        { seedLocalFixturePack },
      ] = await Promise.all([
        import("../scenarios/context"),
        import("../scenarios/background-queue"),
        import("./scenarios"),
      ]);
      return async (pool, userId) => {
        installScenarioBackgroundQueue(
          buildScenarioDatabase(pool),
          options.baseURL,
        );
        await seedLocalFixturePack(pool, userId, options.pack, options.baseURL);
      };
    },
  ).finally(() => hooks.deregister());
}
