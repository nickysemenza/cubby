export const DEV_DB_PORT = "15432";
export const DEV_DB_ADDRESS = `127.0.0.1:${DEV_DB_PORT}`;
export const LOCAL_ADMIN_URL = `postgresql://postgres:password@${DEV_DB_ADDRESS}/postgres`;

/** Simulator E2E may create and drop databases only on Cubby's local PostgreSQL port. */
export function assertSimulatorAdminUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "postgresql:" ||
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.port !== DEV_DB_PORT ||
    url.username !== "postgres" ||
    url.password !== "password" ||
    url.pathname !== "/postgres" ||
    url.search !== "" ||
    url.hash !== ""
  )
    throw new Error(
      `Simulator E2E requires the exact local PostgreSQL admin target on port ${DEV_DB_PORT}`,
    );
  return url;
}

/** Only a freshly named native fixture may be interpolated in CREATE/DROP. */
export function assertSimulatorDatabaseName(name: string): void {
  if (!/^cubby_sim_[0-9a-f]{16}$/u.test(name))
    throw new Error(
      "Native E2E requires a disposable database name cubby_sim_<16 hex>",
    );
}
