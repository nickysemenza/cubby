import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema:
    "./src/server/generic/external-account/repo/external-account-sql-schema.ts",
  out: "./src/server/generic/external-account/repo/external-account-migrations",
});
