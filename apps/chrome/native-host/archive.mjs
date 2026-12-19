#!/usr/bin/env node
// Local export only. Keep the raw archive outside the checkout.
import { execFileSync } from "node:child_process";
import { open, unlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const [url, path] = process.argv.slice(2);
if (!path?.endsWith(".mhtml") || !url)
  throw new Error("Pass an HTTPS URL and a new .mhtml file path.");
function call(command, payload) {
  const reply = JSON.parse(
    execFileSync(
      process.execPath,
      [
        fileURLToPath(new URL("./client.mjs", import.meta.url)),
        JSON.stringify({ command, payload }),
      ],
      { maxBuffer: 1024 * 1024, timeout: 95000, encoding: "utf8" },
    ),
  );
  if (!reply.ok) throw new Error(reply.error ?? "Capture failed.");
  return reply.data;
}
const file = await open(path, "wx", 0o600);
try {
  const result = call("inspectUrl", { url, corpus: true, archive: true });
  if (!result.archive)
    throw new Error(
      result.needsHuman ??
        "No archive returned. Check the installed Capture version.",
    );
  const { id, size, images } = result.archive;
  if (!Number.isSafeInteger(size) || size <= 0 || !id)
    throw new Error("Invalid archive descriptor.");
  let offset = 0;
  while (offset < size) {
    const { chunk, next } = call("archiveChunk", { id, offset });
    const bytes = Buffer.from(chunk, "base64");
    if (!bytes.length || next !== offset + bytes.length || next > size)
      throw new Error("Archive interrupted.");
    await file.writeFile(bytes);
    offset = next;
  }
  console.log(JSON.stringify({ size, images }));
} catch (error) {
  await unlink(path);
  throw error;
} finally {
  await file.close();
}
