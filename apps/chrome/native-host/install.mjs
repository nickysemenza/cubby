#!/usr/bin/env node
/**
 * Registers the `com.cubby.capture` Chrome Native Messaging host manifest on
 * macOS or Linux for one unpacked or store Chrome extension ID.
 *
 * Usage:
 *   pnpm --dir apps/chrome native-host:install <chrome-extension-id>
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const extensionId = process.argv[2]?.trim();
if (!extensionId || !/^[a-p]{32}$/u.test(extensionId)) {
  console.error(
    "Usage: pnpm --dir apps/chrome native-host:install <32-char-chrome-extension-id>",
  );
  process.exit(1);
}

const here = dirname(fileURLToPath(import.meta.url));
const hostPath = resolve(here, "host.mjs");
chmodSync(hostPath, 0o755);

const hostDir =
  platform() === "darwin"
    ? join(
        homedir(),
        "Library",
        "Application Support",
        "Google",
        "Chrome",
        "NativeMessagingHosts",
      )
    : join(homedir(), ".config", "google-chrome", "NativeMessagingHosts");

mkdirSync(hostDir, { recursive: true });
const manifestPath = join(hostDir, "com.cubby.capture.json");
const manifest = {
  name: "com.cubby.capture",
  description: "Local bridge for Cubby Capture Chrome extension",
  path: hostPath,
  type: "stdio",
  allowed_origins: [`chrome-extension://${extensionId}/`],
};

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Installed Native Messaging host at ${manifestPath}`);
console.log(`Reload Cubby Capture in chrome://extensions to connect.`);
