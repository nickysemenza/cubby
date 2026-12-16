import { randomBytes } from "node:crypto";
import { expect, test, vi } from "vite-plus/test";
import {
  databaseUrl,
  prepareDatabaseTemplate,
  withPostgresClient,
} from "../db/schema-template";
import { leaseDatabase, leaseTemplateDatabase } from "./test-database-lease";
import { testServiceConfig } from "./test-service-config";

test("concurrent clones share one sealed template and isolate their writes", async () => {
  const { url, prefix } = testServiceConfig();
  const name = `${prefix}probe_${randomBytes(4).toString("hex")}`;
  const seed = vi.fn(async (target: string) => {
    await withPostgresClient(target, async (client) => {
      await client.query("CREATE TABLE probe (value integer)");
      await client.query("INSERT INTO probe VALUES (1)");
    });
  });
  await Promise.all([
    prepareDatabaseTemplate(url, name, seed),
    prepareDatabaseTemplate(url, name, seed),
  ]);
  expect(seed).toHaveBeenCalledTimes(1);
  await expect(
    withPostgresClient(databaseUrl(url, name), async () => {}),
  ).rejects.toThrow(/not currently accepting connections/u);

  const mutate = async (value: number) => {
    const { lease, prepared } = await leaseTemplateDatabase(
      name,
      ({ databaseUrl: target }) =>
        withPostgresClient(target, async (client) => {
          await client.query("INSERT INTO probe VALUES ($1)", [value]);
          return (await client.query("SELECT value FROM probe ORDER BY value"))
            .rows;
        }),
    );
    await lease.close();
    return prepared;
  };
  expect(await Promise.all([mutate(2), mutate(3)])).toEqual([
    [{ value: 1 }, { value: 2 }],
    [{ value: 1 }, { value: 3 }],
  ]);
});

test("failed template seeding and lease setup drop their databases", async () => {
  const { url, prefix } = testServiceConfig();
  const templateName = `${prefix}probe_${randomBytes(4).toString("hex")}`;
  let cloneName: string | undefined;
  await expect(
    prepareDatabaseTemplate(url, templateName, async () => {
      throw new Error("synthetic seed failure");
    }),
  ).rejects.toThrow("synthetic seed failure");
  await expect(
    leaseDatabase("migration", async ({ name }) => {
      cloneName = name;
      throw new Error("synthetic setup failure");
    }),
  ).rejects.toThrow("synthetic setup failure");
  const { rows } = await withPostgresClient(url, (admin) =>
    admin.query("SELECT datname FROM pg_database WHERE datname IN ($1, $2)", [
      templateName,
      cloneName,
    ]),
  );
  expect(rows).toEqual([]);
  await prepareDatabaseTemplate(url, templateName, async () => {});
});
