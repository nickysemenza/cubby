import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema: "../../packages/usda/src/release/sql-schema.ts",
  out: "./src/domains/usda-release/server/repo/migrations",
});
