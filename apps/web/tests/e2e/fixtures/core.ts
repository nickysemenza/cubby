import type { Page } from "@playwright/test";
import { z } from "zod";
import type { testUserId } from "@cubby/schemas/testing";
import type { Database } from "~/server/db";
import type { EntityBrowserMutationCommand } from "~/server/entity-kernel/contracts";
import type {
  CreatableEntity,
  EntityOverrides,
} from "#web/tooling/factories/build.ts";
import type { createPostgresPool } from "#web/tooling/db/postgres-pool.ts";
import type { buildKernelContext } from "#web/tooling/scenarios/context.ts";
import { installBuildConstants } from "../support/build-constants";
import { e2eFaker } from "../support/e2e-helpers";

installBuildConstants();

type CreatedEntity = { id: string };

/** Fixture callers consume an identity, not the mutation's detail projection. */
async function createIdentityFixture<Input>(
  context: ReturnType<typeof buildKernelContext>,
  entity: Extract<EntityBrowserMutationCommand, { action: "create" }>["entity"],
  input: Input,
): Promise<CreatedEntity> {
  const [
    { entityBrowserMutationCommandSchema },
    { executeEntityMutationRead },
  ] = await Promise.all([
    import("~/server/entity-kernel/contracts"),
    import("~/server/entity-kernel/execute"),
  ]);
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
let openingFixture: Promise<Database> | undefined;

const fixtureUserIds = new WeakMap<object, Promise<FixtureUserId>>();

export function openFixtureDb(): Promise<Database> {
  if (fixture) return Promise.resolve(fixture.database);
  if (openingFixture) return openingFixture;
  const connectionString =
    process.env.E2E_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!connectionString) {
    return Promise.reject(
      new Error(
        "E2E_DATABASE_URL is required for server-side Playwright fixtures",
      ),
    );
  }
  openingFixture = (async () => {
    const [
      { createPostgresPool },
      { drizzle },
      { relationalSchema },
      { createDatabase },
    ] = await Promise.all([
      import("#web/tooling/db/postgres-pool.ts"),
      import("drizzle-orm/node-postgres"),
      import("~/server/db/schema"),
      import("~/server/db/database-runtime"),
    ]);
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
  })().finally(() => {
    openingFixture = undefined;
  });
  return openingFixture;
}

export function getFixtureDb(): Database {
  if (!fixture) {
    throw new Error(
      "Fixture database is not open; ensure openFixtureDb() ran in the worker fixture",
    );
  }
  return fixture.database;
}

export async function closeFixtureDb(): Promise<void> {
  openingFixture = undefined;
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
    const { testUserId } = await import("@cubby/schemas/testing");
    return testUserId(userId);
  })();
  fixtureUserIds.set(context, pending);
  return pending;
}

/** Authenticated binding for production import writers in convergence scenarios.
 * Economic records are created by those writers, never fixture inserts. */
export async function createEvidenceHarnessContext(page: Page) {
  const [db, userId, { buildActorContext }] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    import("@cubby/schemas/context"),
  ]);
  return { db, actor: buildActorContext(userId, "web") };
}

export async function createFixture<Input>(
  page: Page,
  entity: Extract<EntityBrowserMutationCommand, { action: "create" }>["entity"],
  input: Input,
): Promise<CreatedEntity> {
  const [db, userId, { buildKernelContext }, { drainDerivedRefreshFrontier }] =
    await Promise.all([
      openFixtureDb(),
      fixtureUserId(page),
      import("#web/tooling/scenarios/context.ts"),
      import("~/server/testing/derived-refresh"),
    ]);
  const context = buildKernelContext(db, userId);
  const created = await createIdentityFixture(context, entity, input);
  await drainDerivedRefreshFrontier(db);
  return created;
}

/** The kernel context a fixture writes through, acting as the page's signed-in user. */
export async function fixtureKernelContext(page: Page) {
  const [db, userId, { buildKernelContext }] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    import("#web/tooling/scenarios/context.ts"),
  ]);
  return buildKernelContext(db, userId);
}

/** Build one entity payload from factory defaults plus `overrides` on demand. */
export async function buildEntityFixture<E extends CreatableEntity>(
  entity: E,
  overrides: EntityOverrides<E> = {},
) {
  const { buildEntity } = await import("#web/tooling/factories/build.ts");
  return buildEntity(entity, overrides);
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
  const [context, faker, { buildEntity }, { drainDerivedRefreshFrontier }, db] =
    await Promise.all([
      fixtureKernelContext(page),
      e2eFaker(),
      import("#web/tooling/factories/build.ts"),
      import("~/server/testing/derived-refresh"),
      openFixtureDb(),
    ]);
  const created = await createIdentityFixture(
    context,
    entity,
    buildEntity(entity, overrides, { faker }),
  );
  await drainDerivedRefreshFrontier(db);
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
  const [
    db,
    userId,
    faker,
    { withMoneyLock },
    { buildKernelContext },
    { buildEntity },
    { drainDerivedRefreshFrontier },
  ] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    e2eFaker(),
    import("~/server/db/money-lock"),
    import("#web/tooling/scenarios/context.ts"),
    import("#web/tooling/factories/build.ts"),
    import("~/server/testing/derived-refresh"),
  ]);
  const created = await withMoneyLock(db, async (lockedDb) => {
    const context = buildKernelContext(lockedDb, userId);
    return build(
      (entity, input) =>
        createIdentityFixture(
          context,
          entity,
          buildEntity(entity, input, { faker }),
        ),
      lockedDb,
    );
  });
  await drainDerivedRefreshFrontier(db);
  return created;
}

/** The signed-in user's member LedgerParty, created on first use. */
export async function ensureMemberParty(page: Page, name: string) {
  const [
    db,
    userId,
    { and, eq, isNull },
    { getDb },
    schema,
    { insertWithShortcode },
  ] = await Promise.all([
    openFixtureDb(),
    fixtureUserId(page),
    import("drizzle-orm"),
    import("~/server/db/helpers/core"),
    import("~/server/db/schema"),
    import("~/server/generic/shortcode/repo/shortcode-utils"),
  ]);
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
