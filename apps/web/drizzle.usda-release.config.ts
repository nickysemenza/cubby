import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema: "./src/domains/usda-release/server/repo/sql-schema.ts",
  out: "./src/domains/usda-release/server/repo/migrations",
});
