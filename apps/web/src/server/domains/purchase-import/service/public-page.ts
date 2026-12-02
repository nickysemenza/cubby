import { resolve4 } from "node:dns/promises";
import { connect } from "node:tls";

import {
  validateExternalHttpUrl,
  isPublicInternetAddress,
} from "@cubby/shared/external-fetch";

import { wasm } from "~/server/wasm";

function readVerifiedPage(ip: string, hostname: string, signal: AbortSignal) {
  return new Promise<Buffer>((accept, reject) => {
    signal.throwIfAborted();
    const socket = connect({
      host: ip,
      port: 443,
      servername: hostname,
      rejectUnauthorized: true,
    });
    const abort = () =>
      socket.destroy(new Error("The public page exceeded its time limit."));
    signal.addEventListener("abort", abort, { once: true });
    socket.once("close", () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("The public page closed before the response finished."));
    });
    const chunks: Buffer[] = [];
    let received = 0;
    socket.once("secureConnect", () => {
      if (!socket.authorized) {
        socket.destroy(
          new Error("The seller certificate could not be verified."),
        );
        return;
      }
      socket.write(
        `GET / HTTP/1.0\r\nHost: ${hostname}\r\nAccept: text/plain, text/html\r\nConnection: close\r\n\r\n`,
      );
    });
    socket.on("data", (chunk: Buffer) => {
      received += chunk.byteLength;
      if (received > 128 * 1024)
        socket.destroy(new Error("The public page exceeds the byte limit."));
      else chunks.push(chunk);
    });
    socket.once("error", reject);
    socket.once("end", () => accept(Buffer.concat(chunks)));
  });
}

/** Only the retained seller's public home page may be fetched. Redirects cannot introduce a path or another seller. */
export async function readPublicSellerPage(
  homepage: string,
  resolve: (host: string) => Promise<string[]> = resolve4,
  readPage = readVerifiedPage,
) {
  const original = validateExternalHttpUrl(homepage);
  const signal = AbortSignal.timeout(5000);
  let next = original;
  for (let hop = 0; hop <= 2; hop++) {
    if (
      next.protocol !== "https:" ||
      next.port ||
      next.search ||
      next.hash ||
      next.pathname !== "/" ||
      next.hostname.replace(/^www\./u, "") !==
        original.hostname.replace(/^www\./u, "")
    )
      throw new Error(
        "Waiting for a public seller home page without a private path or query.",
      );
    signal.throwIfAborted();
    const addresses = await Promise.race([
      resolve(next.hostname),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        }),
      ),
    ]);
    const ip = addresses[0];
    if (!ip || !addresses.every(isPublicInternetAddress))
      throw new Error("The seller hostname has no verified public address.");
    // Connect to the verified IP. TLS still authenticates the DNS name.
    const response = await readPage(ip, next.hostname, signal);
    const boundary = response.indexOf("\r\n\r\n");
    if (boundary < 0 || boundary > 8192)
      throw new Error("The public page returned invalid headers.");
    const [status, ...lines] = response
      .subarray(0, boundary)
      .toString("latin1")
      .split("\r\n");
    const headers = new Headers();
    for (const line of lines) {
      const colon = line.indexOf(":");
      if (colon < 1) throw new Error("Invalid public page header.");
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }
    if (
      /^HTTP\/1\.[01] 30[12378]\b/u.test(status ?? "") &&
      headers.has("location")
    ) {
      next = validateExternalHttpUrl(new URL(headers.get("location")!, next));
      continue;
    }
    const mime = headers
      .get("content-type")
      ?.split(";")[0]
      ?.trim()
      .toLowerCase();
    if (
      !/^HTTP\/1\.[01] 200\b/u.test(status ?? "") ||
      (mime !== "text/html" && mime !== "text/plain") ||
      headers.has("content-encoding") ||
      headers.has("transfer-encoding")
    )
      throw new Error("Waiting for a readable public text page.");
    const body = response.subarray(boundary + 4).toString("utf8");
    return {
      url: next.href,
      text: (mime === "text/html"
        ? wasm.compact_email_html(body).text
        : body
      ).slice(0, 12000),
    };
  }
  throw new Error("The public page exceeded the redirect limit.");
}
