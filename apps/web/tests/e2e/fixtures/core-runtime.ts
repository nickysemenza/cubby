import { getDb } from "~/server/db/helpers/core";
import { relationalSchema } from "~/server/db/schema";
import { createDatabase } from "~/server/db/database-runtime";
import { createPostgresPool } from "#web/tooling/db/postgres-pool.ts";
import { installBuildConstants } from "../support/build-constants";
import { buildActorContext } from "@cubby/schemas/context";
import { testUserId } from "@cubby/schemas/testing";
import type { Page } from "@playwright/test";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";

import { z } from "zod";
import { Database } from "~/server/db";
import * as schema from "~/server/db/schema";
import {
  entityBrowserMutationCommandSchema,
  type EntityBrowserMutationCommand,
} from "~/server/entity-kernel/contracts";
import { executeEntityMutationRead } from "~/server/entity-kernel/execute";
import {
  type CreatableEntity,
  type EntityOverrides,
  buildEntity,
} from "#web/tooling/factories/build.ts";
import { buildKernelContext } from "#web/tooling/scenarios/context.ts";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { drainDerivedRefreshFrontier } from "~/server/testing/derived-refresh";
import { withMoneyLock } from "~/server/db/money-lock";
import { e2eFaker } from "../support/e2e-helpers";

installBuildConstants();

type CreatedEntity = { id: string };

/** Fixture callers consume an identity, not the mutation's detail projection. */
async function createIdentityFixture<Input>(
  context: ReturnType<typeof buildKernelContext>,
  entity: Extract<EntityBrowserMutationCommand, { action: "create" }>["entity"],
  input: Input,
): Promise<CreatedEntity> {
  const command = entityBrowserMutationCommandSchema.parse({
    action: "create",
    entity,
    data: input,
  });
  if (command.action !== "create") throw new Error("Expected fixture create");
  const result = await executeEntityMutationRead(context, command, ["id"]);
  return z.object({ id: z.string().min(1) }).parse(result.item);
}

const fixtureSessionSchema = z.object({
  user: z.object({ id: z.string().min(1) }).optional(),
});

type FixtureUserId = ReturnType<typeof testUserId>;

let fixture:
  | { database: Database; pool: ReturnType<typeof createPostgresPool> }
  | undefined;

const fixtureUserIds = new WeakMap<object, Promise<FixtureUserId>>();

export function getFixtureDb(): Database {
  if (fixture) return fixture.database;
  const connectionString =
    process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "E2E_DATABASE_URL is required for server-side Playwright fixtures",
    );
  }
  const pool = createPostgresPool({
    connectionString,
    max: 8,
    allowExitOnIdle: true,
  });
  const client = drizzle({
    client: pool,
    relations: relationalSchema,
    paramsInErrors: true,
  });
  const database = createDatabase(() => ({
    client,
    withConnection: (run) => run(client),
  }));
  fixture = { database, pool };
  return database;
}

export async function closeFixtureDb(): Promise<void> {
  const active = fixture;
  fixture = undefined;
  await active?.pool.end();
}

export function fixtureUserId(page: Page): Promise<FixtureUserId> {
  const context = page.context();
  const existing = fixtureUserIds.get(context);
  if (existing) return existing;

  const pending = (async () => {
    const response = await page.request.get("/api/auth/get-session");
    if (!response.ok()) {
      throw new Error(`Fixture session lookup failed: ${response.status()}`);
    }
    const session = fixtureSessionSchema.parse(await response.json());
    const userId = session.user?.id;
    if (!userId) {
      throw new Error("Fixture session has no authenticated user id");
    }
    return testUserId(userId);
  })();
  fixtureUserIds.set(context, pending);
  return pending;
}

/** Authenticated binding for production import writers in convergence scenarios.
 * Economic records are created by those writers, never fixture inserts. */
export async function createEvidenceHarnessContext(page: Page) {
  const userId = await fixtureUserId(page);
  return { db: getFixtureDb(), actor: buildActorContext(userId, "web") };
}

export async function createFixture<Input>(
  page: Page,
  entity: Extract<EntityBrowserMutationCommand, { action: "create" }>["entity"],
  input: Input,
): Promise<CreatedEntity> {
  const context = buildKernelContext(getFixtureDb(), await fixtureUserId(page));
  const created = await createIdentityFixture(context, entity, input);
  await drainDerivedRefreshFrontier(getFixtureDb());
  return created;
}

/** The kernel context a fixture writes through, acting as the page's signed-in user. */
export async function fixtureKernelContext(page: Page) {
  return buildKernelContext(getFixtureDb(), await fixtureUserId(page));
}

/**
 * Create one entity from factory defaults plus `overrides`. Filler fields come
 * from the running test's seeded Faker; anything a test asserts on (a name it
 * locates by) belongs in `overrides`, shaped `${label} ${token}`.
 */
export async function createEntityFixture<E extends CreatableEntity>(
  page: Page,
  entity: E,
  overrides: EntityOverrides<E> = {},
): Promise<CreatedEntity> {
  const created = await createIdentityFixture(
    await fixtureKernelContext(page),
    entity,
    buildEntity(entity, overrides, {
      faker: await e2eFaker(),
    }),
  );
  await drainDerivedRefreshFrontier(getFixtureDb());
  return created;
}

/** Commit a fixture cohort together, then settle its derived projections. */
export async function createEntityFixtures<E extends CreatableEntity>(
  page: Page,
  entity: E,
  overrides: readonly EntityOverrides<E>[],
): Promise<CreatedEntity[]> {
  return createFixtureGraph(page, async (create) => {
    const rows: CreatedEntity[] = [];
    for (const input of overrides) rows.push(await create(entity, input));
    return rows;
  });
}

/** Prerequisites with no intermediate reads publish only their committed graph. */
export async function createFixtureGraph<Result>(
  page: Page,
  build: (
    create: <E extends CreatableEntity>(
      entity: E,
      overrides: EntityOverrides<E>,
    ) => Promise<CreatedEntity>,
    db: Database,
  ) => Promise<Result>,
): Promise<Result> {
  const userId = await fixtureUserId(page);
  const faker = await e2eFaker();
  const created = await withMoneyLock(getFixtureDb(), async (db) => {
    const context = buildKernelContext(db, userId);
    return build(
      (entity, input) =>
        createIdentityFixture(
          context,
          entity,
          buildEntity(entity, input, { faker }),
        ),
      db,
    );
  });
  await drainDerivedRefreshFrontier(getFixtureDb());
  return created;
}

/** The signed-in user's member LedgerParty, created on first use. */
export async function ensureMemberParty(page: Page, name: string) {
  const db = getFixtureDb();
  const userId = await fixtureUserId(page);
  const [existing] = await getDb(db)
    .select()
    .from(schema.ledgerParty)
    .where(
      and(
        eq(schema.ledgerParty.userId, userId),
        eq(schema.ledgerParty.kind, "member"),
        isNull(schema.ledgerParty.deletedAt),
      ),
    )
    .limit(1);
  return (
    existing ??
    (await insertWithShortcode(db, "ledgerParty", {
      name: `${name} member`,
      kind: "member",
      userId,
    }))
  );
}
