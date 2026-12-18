import { afterEach, expect, it, vi } from "vite-plus/test";

afterEach(() => {
  vi.unstubAllEnvs();
});

it("allows the Worker to load server environment without a DATABASE_URL secret", async () => {
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("E2E_DATABASE_URL", "");

  const { env } = await vi.importActual<typeof import("./env")>(
    "./env?without-database",
  );
  expect(env.DATABASE_URL).toBeUndefined();
});
