import { expect, test } from "@playwright/test";
import { connect, launch } from "./harness.ts";

test("native archive keeps client-rendered rows, images and CSS offline", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    const url = "https://shop.example/account/history";
    await harness.serve(
      url,
      `<!doctype html><link rel="stylesheet" href="/order.css"><main></main><script>
 const observer = new IntersectionObserver(entries => {
   for (const entry of entries) {
     if (!entry.isIntersecting) continue;
     entry.target.src = "https://cdn.shop.example/revealed.png";
     observer.unobserve(entry.target);
   }
 });
 setTimeout(()=>{
 document.querySelector("main").innerHTML='<table style="margin-top:20000px"><tr><td>ORDER-LIVE-104</td><td><img loading="lazy" src="https://cdn.shop.example/item.png" alt="Synthetic cup"></td></tr></table><img width="160" height="160" src="/pixel.svg" alt="Second item"><img width="160" height="160" src="/pixel.svg" alt="Still waiting">';
 observer.observe(document.querySelector('img[alt="Second item"]'));
 },20);
 </script>`,
    );
    await harness.context.route("https://shop.example/order.css", (route) =>
      route.fulfill({ contentType: "text/css", body: "table{color:red}" }),
    );
    await harness.context.route("https://shop.example/pixel.svg", (route) =>
      route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="2"/>',
      }),
    );
    await connect(harness);
    const command = (command: string, payload: Record<string, unknown>) =>
      harness.worker.evaluate(
        ({ command, payload }) =>
          (
            globalThis as unknown as {
              nativeCommand: (
                c: string,
                p: unknown,
              ) => Promise<{
                ok: boolean;
                error?: string;
                data: {
                  snapshot: { html: string };
                  archive: { id: string; size: number };
                  chunk: string;
                  next: number;
                };
              }>;
            }
          ).nativeCommand(command, payload),
        { command, payload },
      );
    // Lose the first temporary file before its bytes are copied. A retry
    // must still serialize the real rendered page in this same tab.
    await harness.worker.evaluate(() => {
      const capture = chrome.pageCapture.saveAsMHTML;
      chrome.pageCapture.saveAsMHTML = (_details, callback) => {
        chrome.pageCapture.saveAsMHTML = capture;
        const missing = new Blob(["missing"]);
        missing.arrayBuffer = async () => {
          throw new DOMException("Temporary file gone", "NotFoundError");
        };
        callback(missing);
      };
    });
    const reply = await command("inspectUrl", {
      url,
      corpus: true,
      archive: true,
    });
    expect(reply, reply.error).toMatchObject({
      ok: true,
      data: {
        archive: {
          size: expect.any(Number),
          images: { total: 3, loaded: 2, placeholders: 1 },
        },
      },
    });
    expect(reply.data.snapshot.html).toContain(
      "https://cdn.shop.example/revealed.png",
    );
    expect(reply.data.snapshot.html).toContain("Still waiting");
    expect(reply.data.snapshot.html).not.toContain("pixel.svg");
    const { id, size } = reply.data.archive;
    let offset = 0;
    const chunks: Buffer[] = [];
    while (offset < size) {
      const part = await command("archiveChunk", { id, offset });
      expect(part, part.error).toMatchObject({ ok: true });
      const { data } = part;
      const bytes = Buffer.from(data.chunk, "base64");
      expect(bytes.length).toBeGreaterThan(0);
      expect(data.next).toBe(offset + bytes.length);
      chunks.push(bytes);
      offset = data.next;
    }
    expect(offset).toBe(size);
    const raw = Buffer.concat(chunks)
      .toString("latin1")
      .replaceAll("=\r\n", "");
    expect(raw).toContain("ORDER-LIVE-104");
    expect(raw).toContain(
      "Content-Location: https://cdn.shop.example/revealed.png",
    );
    expect(raw).toContain("Content-Type: image/png");
    expect(raw).toContain("Content-Type: text/css");
    expect((await command("archiveChunk", { id, offset: 0 })).ok).toBe(false);
  } finally {
    await harness.cleanup();
  }
});
