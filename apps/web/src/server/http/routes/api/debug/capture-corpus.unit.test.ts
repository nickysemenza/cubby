import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, it, vi } from "vite-plus/test";

import { readCorpus } from "./capture-corpus";

it("only reads this session's files at the listed revision", async () => {
  const f = {
    user: "fixture",
    delegated: false,
    get: vi.fn(),
    readFile: vi.fn(),
  };
  const hash = "a".repeat(40);
  const id = "b".repeat(24);
  const owner = await sha256Hex("fixture");
  f.get.mockReturnValue({
    log: () => [{ hash }],
    readFile: f.readFile,
    [Symbol.dispose]() {},
  });
  f.readFile.mockImplementation(({ path }: { path: string }) =>
    path.startsWith(owner + "/")
      ? Response.json(path.endsWith("/index.json") ? [{ id }] : { id })
      : null,
  );
  const read = (query = "") =>
    readCorpus(
      new Request("https://example.org/api/debug/capture-corpus" + query),
      f.delegated ? null : f.user,
      f,
    );
  f.delegated = true;
  expect((await read()).status).toBe(403);
  f.delegated = false;
  expect((await read("?id=../index")).status).toBe(400);
  expect(f.get).not.toHaveBeenCalled();
  expect((await read("?id=" + id + "&revision=old")).status).toBe(409);
  expect(f.readFile).not.toHaveBeenCalled();
  const res = await read();
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(await res.json()).toEqual({ revision: hash, cases: [{ id }] });
  const query = "?id=" + id + "&revision=" + hash;
  expect(await (await read(query)).json()).toEqual({ id });
  expect(f.readFile).toHaveBeenLastCalledWith({
    path: owner + "/" + id + ".json",
    ref: hash,
  });
  f.user = "other";
  expect((await read(query + "&owner=" + owner)).status).toBe(404);
});
