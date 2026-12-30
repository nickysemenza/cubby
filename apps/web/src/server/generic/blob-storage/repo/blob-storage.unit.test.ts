import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { decodeGzipJson, encodeGzipJson } from "./blob-storage";

it("round trips gzip JSON and rejects a truncated stream", async () => {
  const schema = z.object({ label: z.string() });
  const input = { label: "synthetic blob" };
  const bytes = await encodeGzipJson(schema, input);
  await expect(decodeGzipJson(schema, bytes)).resolves.toEqual(input);
  await expect(
    decodeGzipJson(schema, bytes.slice(0, -4)),
  ).rejects.toMatchObject({
    name: "TypeError",
  });
});
