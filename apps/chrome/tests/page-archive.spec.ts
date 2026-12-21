import { expect, test } from "@playwright/test";
import { connect, launch, type Harness } from "./harness.ts";

type NativeReply = {
  ok: boolean;
  error?: string;
  data: {
    snapshot: { html: string };
    archive: {
      id: string;
      size: number;
      scale: number;
      images: { total: number; loaded: number; placeholders: number };
    };
    chunk: string;
    next: number;
  };
};

const PIXEL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="2"/>';

function nativeCommand(
  harness: Harness,
  command: string,
  payload: Record<string, unknown>,
) {
  return harness.worker.evaluate(
    ({ command, payload }) =>
      (
        globalThis as unknown as {
          nativeCommand: (c: string, p: unknown) => Promise<NativeReply>;
        }
      ).nativeCommand(command, payload),
    { command, payload },
  );
}

async function readArchiveMhtml(harness: Harness, id: string, size: number) {
  let offset = 0;
  const chunks: Buffer[] = [];
  while (offset < size) {
    const part = await nativeCommand(harness, "archiveChunk", { id, offset });
    expect(part, part.error).toMatchObject({ ok: true });
    const { data } = part;
    const bytes = Buffer.from(data.chunk, "base64");
    expect(bytes.length).toBeGreaterThan(0);
    expect(data.next).toBe(offset + bytes.length);
    chunks.push(bytes);
    offset = data.next;
  }
  expect(offset).toBe(size);
  return Buffer.concat(chunks).toString("latin1").replaceAll("=\r\n", "");
}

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
     if (entry.target.tagName === "A") {
       const replacement = new Image();
       replacement.alt = "Mounted item";
       replacement.loading = "lazy";
       replacement.src = "https://cdn.shop.example/mounted.png";
       entry.target.replaceChildren(replacement);
     } else entry.target.src = "https://cdn.shop.example/revealed.png";
     observer.unobserve(entry.target);
   }
 });
 setTimeout(()=>{
 document.querySelector("main").innerHTML='<table style="margin-top:20000px"><tr><td>ORDER-LIVE-104</td><td><img loading="lazy" src="https://cdn.shop.example/item.png" alt="Synthetic cup"></td></tr></table><img width="160" height="160" src="/pixel.svg" alt="Second item"><img width="160" height="160" src="/pixel.svg" alt="Still waiting">';
 observer.observe(document.querySelector('img[alt="Second item"]'));
 // The link reserves the photo area. The image itself stays at its intrinsic
 // pixel size until the page sees it, even in an inactive tab.
 for (let i=0; i<16; i++) {
   const link = document.createElement("a");
   link.href = "/items/"+i;
   link.style.cssText = "display:block;width:180px;height:210px;margin-top:150px";
   link.innerHTML = '<div><img src="/pixel.svg" alt="Linked item '+i+'"></div>';
   document.querySelector("main").append(link);
   if(i<15) observer.observe(link.querySelector("img"));
 }
 const row = document.createElement("a");
 row.href = "/items/mounted";
 row.style.cssText = "display:block;width:180px;height:210px;margin-top:2000px;margin-bottom:2000px";
 row.innerHTML = '<img alt="Waiting for mount" style="width:0;height:0">';
 document.querySelector("main").append(row);
 observer.observe(row);
 document.querySelector("main").insertAdjacentHTML("beforeend", '<img hidden src="/pixel.svg">');
 },20);
 </script>`,
    );
    await harness.context.route("https://shop.example/order.css", (route) =>
      route.fulfill({ contentType: "text/css", body: "table{color:red}" }),
    );
    await harness.context.route("https://shop.example/pixel.svg", (route) =>
      route.fulfill({ contentType: "image/svg+xml", body: PIXEL_SVG }),
    );
    await connect(harness);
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
    const reply = await nativeCommand(harness, "inspectUrl", {
      url,
      corpus: true,
      archive: true,
    });
    expect(reply, reply.error).toMatchObject({
      ok: true,
      data: {
        archive: {
          size: expect.any(Number),
          scale: expect.any(Number),
          images: { total: 21, loaded: 18, placeholders: 2 },
        },
      },
    });
    expect(reply.data.archive.scale).toBeGreaterThan(0);
    expect(reply.data.snapshot.html).toContain(
      "https://cdn.shop.example/revealed.png",
    );
    expect(reply.data.snapshot.html).toContain("Still waiting");
    const linked =
      reply.data.snapshot.html.match(/<img alt="Linked item \d+"[^>]*>/gu) ??
      [];
    expect(linked).toHaveLength(16);
    expect(
      linked.filter((tag) =>
        tag.includes('src="https://cdn.shop.example/revealed.png"'),
      ),
    ).toHaveLength(15);
    expect(linked[15]).not.toContain("src=");
    expect(reply.data.snapshot.html).not.toContain("pixel.svg");
    const { id, size } = reply.data.archive;
    const raw = await readArchiveMhtml(harness, id, size);
    expect(raw).toContain("ORDER-LIVE-104");
    expect(raw).toContain(
      "Content-Location: https://cdn.shop.example/mounted.png",
    );
    expect(raw).toContain(
      "Content-Location: https://cdn.shop.example/revealed.png",
    );
    expect(raw).toContain("Content-Type: image/png");
    expect(raw).toContain("Content-Type: text/css");
    expect(
      (await nativeCommand(harness, "archiveChunk", { id, offset: 0 })).ok,
    ).toBe(false);
  } finally {
    await harness.cleanup();
  }
});

test("native archive reveals placeholders swapped by a throttled window scroll handler", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    const url = "https://shop.example/account/throttled-history";
    const count = 15;
    await harness.serve(
      url,
      `<!doctype html><style>body{margin:0}</style><header style="height:120px">Order history</header><main></main><script>
 const main = document.querySelector("main");
 for (let i = 0; i < ${count}; i++) {
   const link = document.createElement("a");
   link.href = "/items/" + i;
   link.dataset.src = "https://cdn.shop.example/throttled-" + i + ".png";
   link.style.cssText = "display:block;width:180px;height:210px;margin-bottom:90px";
   link.innerHTML = '<div><img src="/pixel.svg" alt="Throttled item ' + i + '"></div>';
   main.append(link);
 }
 function revealVisible() {
   for (const link of main.querySelectorAll("a[data-src]")) {
     const rect = link.getBoundingClientRect();
     if (rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
     const img = link.querySelector("img");
     if (!img || !link.dataset.src) continue;
     img.src = link.dataset.src;
     delete link.dataset.src;
   }
 }
 window.scrollTo(0, 120);
 revealVisible();
 let timer;
 window.addEventListener("scroll", () => {
   if (timer) return;
   timer = setTimeout(() => { timer = null; revealVisible(); }, 100);
 });
 </script>`,
    );
    await harness.context.route("https://shop.example/pixel.svg", (route) =>
      route.fulfill({ contentType: "image/svg+xml", body: PIXEL_SVG }),
    );
    await connect(harness);
    // Inspect scroll position at the instant Chrome takes the snapshot.
    await harness.worker.evaluate(() => {
      const capture = chrome.pageCapture.saveAsMHTML;
      chrome.pageCapture.saveAsMHTML = (details, callback) => {
        chrome.pageCapture.saveAsMHTML = capture;
        void chrome.scripting
          .executeScript({
            target: { tabId: details.tabId },
            func: () => {
              document.documentElement.dataset.savedScroll = String(scrollY);
            },
          })
          .finally(() => capture.call(chrome.pageCapture, details, callback));
      };
    });
    const reply = await nativeCommand(harness, "inspectUrl", {
      url,
      corpus: true,
      archive: true,
    });
    expect(reply, reply.error).toMatchObject({
      ok: true,
      data: {
        archive: {
          size: expect.any(Number),
          images: { total: count, loaded: count, placeholders: 0 },
        },
      },
    });
    const images =
      reply.data.snapshot.html.match(/<img alt="Throttled item \d+"[^>]*>/gu) ??
      [];
    expect(images).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      expect(images[i]).toContain(
        `src="https://cdn.shop.example/throttled-${i}.png"`,
      );
      expect(images[i]).not.toContain('width="1"');
    }
    expect(reply.data.snapshot.html).not.toContain("pixel.svg");

    const raw = await readArchiveMhtml(
      harness,
      reply.data.archive.id,
      reply.data.archive.size,
    );
    expect(raw).toMatch(/data-saved-scroll=(?:3D)?"120"/u);
    expect(raw).toContain("Content-Type: image/png");
    for (let i = 0; i < count; i++) {
      expect(raw).toContain(
        `Content-Location: https://cdn.shop.example/throttled-${i}.png`,
      );
    }
  } finally {
    await harness.cleanup();
  }
});

test("native inspectUrl reports guarded tab load and settle timings only for non-corpus reads", async () => {
  const harness = await launch("consented", { nativeProbe: true });
  try {
    const url = "https://shop.example/";
    await harness.serve(
      url,
      `<!doctype html><main><h1>Synthetic Store</h1><p>${"Catalog details ".repeat(12)}</p></main>`,
    );
    await connect(harness);

    const local = await nativeCommand(harness, "inspectUrl", { url });
    expect(local, local.error).toMatchObject({
      ok: true,
      data: {
        loadMs: expect.any(Number),
        settleMs: expect.any(Number),
        dom: { ready: true, settled: true, primaryChars: expect.any(Number) },
        snapshot: { pageUrl: url },
      },
    });
    const corpus = await nativeCommand(harness, "inspectUrl", {
      url,
      corpus: true,
    });
    expect(corpus, corpus.error).toMatchObject({
      ok: true,
      data: { snapshot: { html: expect.stringContaining("Synthetic Store") } },
    });
    expect(corpus.data).not.toHaveProperty("loadMs");
    expect(corpus.data).not.toHaveProperty("settleMs");
    expect(corpus.data).not.toHaveProperty("dom");
  } finally {
    await harness.cleanup();
  }
});
