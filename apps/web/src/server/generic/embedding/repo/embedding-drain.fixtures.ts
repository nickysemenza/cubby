import type { SearchableEntityRef } from "@cubby/schemas/search";
import { fromPartial } from "@total-typescript/shoehorn";

import {
  getCoordinatorHostEnv,
  getHouseholdMachineryNamespace,
  withCfEnv,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import {
  countUnembeddedSearchDocuments,
  prepareSearchDocuments,
  publishPreparedSearchDocuments,
} from "~/server/generic/search/repo/search-document";
import { HouseholdMachineryFake } from "~/server/testing/household-machinery";
import {
  scheduleEmbeddingSync,
  type EmbeddingRefreshPort,
} from "~/server/workflows/background-tasks/embedding";

const fallbackMachinery = new WeakMap<Database, HouseholdMachineryFake>();

function resolveMachinery(db: Database): {
  fake: HouseholdMachineryFake;
  bound: boolean;
} {
  const existing = getHouseholdMachineryNamespace()?.getByName("household");
  if (existing instanceof HouseholdMachineryFake) {
    return { fake: existing, bound: true };
  }
  let fake = fallbackMachinery.get(db);
  if (!fake) {
    fake = new HouseholdMachineryFake();
    fallbackMachinery.set(db, fake);
  }
  return { fake, bound: false };
}

function withMachinery<T>(
  fake: HouseholdMachineryFake,
  bound: boolean,
  run: () => Promise<T>,
): Promise<T> {
  return bound
    ? run()
    : withCfEnv(
        fromPartial<Env>({
          ...getCoordinatorHostEnv(),
          HOUSEHOLD_MACHINERY: fake.namespace,
        }),
        run,
      );
}

/** Publish search documents and schedule the singleton `embedding.sync` pass. */
export async function markEmbeddingFixture(
  db: Database,
  refs: readonly SearchableEntityRef[],
) {
  const { fake, bound } = resolveMachinery(db);
  const run = async () => {
    const prepared = await prepareSearchDocuments(db, refs);
    await publishPreparedSearchDocuments(db, prepared);
    await scheduleEmbeddingSync(db);
  };
  return withMachinery(fake, bound, run);
}

/** Run the singleton `embedding.sync` pass with only provider and vector storage faked. */
export async function advanceEmbeddingFixture(
  db: Database,
  port: EmbeddingRefreshPort,
) {
  const { createKernel } = await import("~/server/kernel/kernel");
  const { defineModule } = await import("~/server/kernel/declare");
  const { runDispatchedPass } = await import("~/server/kernel/api");
  const { EMBEDDING_SYNC_PASS, embeddingSyncPass } =
    await import("~/server/generic/embedding/module");
  const { syncEmbeddings } = await import("../service/embedding-sync");
  const { fake, bound } = resolveMachinery(db);
  const run = async () => {
    const kernel = createKernel([
      defineModule({
        name: "embedding",
        passes: [
          {
            ...embeddingSyncPass,
            run: (d, cursor, claim) => syncEmbeddings(d, cursor, claim, port),
          },
        ],
      }),
    ]);
    for (let page = 0; page < 10; page++) {
      const row = fake.passes.get(`${EMBEDDING_SYNC_PASS}\u0000default`);
      if (!row || row.state === "idle" || row.state === "failed") break;
      row.state = "due";
      row.routine = false;
      row.admittedAt = new Date().toISOString();
      row.nextDueAt = new Date().toISOString();
      row.waitCause = null;
      row.claimToken = null;
      const due = fake.claimDuePasses();
      const target = due.find((item) => item.name === EMBEDDING_SYNC_PASS);
      if (!target) break;
      await runDispatchedPass(db, kernel.registry, target);
    }
  };
  return withMachinery(fake, bound, run);
}

export async function embedFixtures(
  db: Database,
  refs: readonly SearchableEntityRef[],
  port: EmbeddingRefreshPort,
) {
  const uniqueRefs = [
    ...new Map(refs.map((ref) => [ref.entityId, ref])).values(),
  ];
  await markEmbeddingFixture(db, uniqueRefs);
  for (let attempt = 0; attempt < 5; attempt++) {
    await advanceEmbeddingFixture(db, port);
    if ((await countUnembeddedSearchDocuments(db)) === 0) return uniqueRefs;
  }
  throw new Error("Synthetic embedding drain did not settle its work items");
}
