import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema: "./src/server/generic/web-fetch/repo/web-fetch-sql-schema.ts",
  out: "./src/server/generic/web-fetch/repo/web-fetch-migrations",
});
