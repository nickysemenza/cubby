import { defineConfig } from "@playwright/test";

/**
 * Loads the built extension into a disposable Chrome for Testing profile per
 * test. Store pages are synthetic fixtures served by request routing and
 * Cubby is a local mock; nothing reaches a real store or a real Cubby.
 */
export default defineConfig({
  testDir: "./tests",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: process.env.CI ? 2 : 1,
  forbidOnly: !!process.env.CI,
  reporter: [["line"]],
  use: { channel: "chromium", trace: "retain-on-failure" },
});
