import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "sqlite",
  driver: "durable-sqlite",
  schema: "./src/domains/calendar/server/repo/sql-schema.ts",
  out: "./src/domains/calendar/server/repo/migrations",
});
