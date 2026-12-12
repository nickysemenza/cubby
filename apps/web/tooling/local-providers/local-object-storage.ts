import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { R2Bucket } from "@cloudflare/workers-types";
import { handleLocalStorageRequest } from "../dev/storage";

const E2E_BUCKET_NAME = "e2e-bucket";
const E2E_KEY_PREFIX = "e2e";

async function readIncomingBody(
  req: IncomingMessage,
): Promise<Buffer | undefined> {
  if (
    req.method === "GET" ||
    req.method === "HEAD" ||
    req.method === "OPTIONS"
  ) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

async function writeFetchResponse(
  res: ServerResponse,
  response: Response,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  if (!response.body) {
    res.end();
    return;
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  res.end(bytes);
}

/**
 * Local public-delivery and test-fixture HTTP server backed by the primary
 * workerd harness's `MEDIA_BUCKET` binding. Starts before the harness so
 * `R2_PUBLIC_URL` can be passed into Worker vars, then attaches to the
 * Worker's live R2 binding as soon as `harness.listen()` resolves.
 */
export async function createE2EObjectStorage() {
  let bucket: R2Bucket | undefined;
  let origin = "";
  const server = createServer((req, res) => {
    void (async () => {
      if (!bucket) {
        res.statusCode = 503;
        res.end("E2E object storage bucket not attached");
        return;
      }
      try {
        const url = new URL(req.url ?? "/", origin);
        // Existing test fixtures PUT/DELETE via `/{bucket}/{key}`; rewrite to the
        // local storage adapter's write prefix so public delivery stays read-only.
        if (url.pathname.startsWith(`/${E2E_BUCKET_NAME}/`)) {
          url.pathname = `/__local-storage/s3${url.pathname}`;
        }
        const headers = new Headers();
        for (const [key, value] of Object.entries(req.headers)) {
          if (Array.isArray(value)) {
            for (const item of value) headers.append(key, item);
          } else if (value !== undefined) {
            headers.set(key, value);
          }
        }
        const body = await readIncomingBody(req);
        const request = new Request(url, {
          method: req.method,
          headers,
          body: body ? new Uint8Array(body) : undefined,
        });
        const handled =
          (await handleLocalStorageRequest(request, {
            MEDIA_BUCKET: bucket,
            R2_BUCKET_NAME: E2E_BUCKET_NAME,
            R2_KEY_PREFIX: E2E_KEY_PREFIX,
          })) ?? new Response(null, { status: 404 });
        await writeFetchResponse(res, handled);
      } catch (error) {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("E2E object storage failed to bind TCP port");
  }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    url: origin,
    attachBucket: (nextBucket: R2Bucket) => {
      bucket = nextBucket;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
