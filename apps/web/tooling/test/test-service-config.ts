export function validateTestAdminUrl(value: string): string {
  const url = new URL(value);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/postgres" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "CUBBY_TEST_DATABASE_URL must be a loopback PostgreSQL admin URL for /postgres",
    );
  }
  return url.href;
}

export function testServiceConfig() {
  const { CUBBY_TEST_DATABASE_URL: url, CUBBY_TEST_RUN: run } = process.env;
  if (!url || !run || !/^[a-f0-9]{24}$/u.test(run)) {
    throw new Error(
      "Run this command through tooling/dev-services/test-services.ts",
    );
  }
  return { url: validateTestAdminUrl(url), prefix: `cubby_test_${run}_` };
}

export function isTestDatabaseUrl(target: string): boolean {
  if (!process.env.CUBBY_TEST_RUN) return false;
  const { url, prefix } = testServiceConfig();
  const database = new URL(target);
  const name = database.pathname.slice(1);
  database.pathname = "/postgres";
  return (
    database.href === url &&
    name.startsWith(prefix) &&
    /^[a-z0-9_]{1,63}$/u.test(name)
  );
}
