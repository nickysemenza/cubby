// Native-only, short-lived export. The browser serializes the rendered frame
// and its loaded resources. A capture is never sent to the Cubby server.
type Archive = {
  id: string;
  blob: Blob;
  expires: number;
  allowed: () => Promise<boolean>;
};
let current: Archive | undefined;

export function keepArchive(blob: Blob, allowed: Archive["allowed"]) {
  const id = crypto.randomUUID();
  current = { id, blob, allowed, expires: Date.now() + 120_000 };
  setTimeout(() => {
    if (current?.id === id) current = undefined;
  }, 120_000);
  return { id, size: blob.size };
}

export async function archiveChunk({ id, offset }: Record<string, unknown>) {
  const file = current;
  if (
    !file ||
    file.id !== id ||
    file.expires <= Date.now() ||
    typeof offset !== "number" ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset >= file.blob.size
  )
    return null;
  // Native host messages cap at 1 MiB. Allow room for JSON and base64.
  const bytes = new Uint8Array(
    await file.blob.slice(offset, offset + 512 * 1024).arrayBuffer(),
  );
  if (
    !bytes.length ||
    !(await file.allowed()) ||
    file !== current ||
    file.expires <= Date.now()
  )
    return null;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 16384)
    binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  const next = offset + bytes.length;
  if (next === file.blob.size) current = undefined;
  return { chunk: btoa(binary), next };
}

// Only the temporary inspection tab loads resources. Use the browser's own URL
// selection (picture/srcset) and request policy, including for CDN images.
export async function settleImages(
  expectedUrl: string,
  mode: "reveal" | "retry" | "inspect" | "linked",
  permitted: string[] = [],
) {
  if (location.href !== expectedUrl) return null;
  // Some pages replace a tiny placeholder only when its row enters the
  // viewport. Visit the original rows only. Never follow infinite scroll.
  const placeholder = (image: HTMLImageElement) => {
    if (!image.isConnected || image.naturalWidth > 2 || image.naturalHeight > 2)
      return false;
    if (
      !image.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    )
      return false;
    const rect = image.getBoundingClientRect();
    if (rect.width >= 32 && rect.height >= 32) return true;
    // Some links reserve the photo area while their labelled image stays
    // pixel-sized until it intersects the viewport.
    const link = image.alt.trim() && image.closest("a[href]");
    if (!link) return false;
    const slot = link.getBoundingClientRect();
    return slot.width >= 32 && slot.height >= 32;
  };
  const measure = () => {
    let loaded = 0;
    let placeholders = 0;
    for (const image of document.images) {
      if (placeholder(image)) placeholders++;
      else if (
        image.complete &&
        (image.naturalWidth > 2 || image.naturalHeight > 2)
      )
        loaded++;
    }
    return {
      total: document.images.length,
      loaded,
      placeholders,
      ...((mode === "reveal" || mode === "retry") && {
        scale: window.devicePixelRatio,
      }),
    };
  };
  // Offline archives have no page scripts or timers to drive lazy loading.
  if (mode === "inspect") return measure();
  const images = Array.from(document.images);
  // Reserve the last part of the budget for replacements mounted by the page.
  const deadline = performance.now() + 3500;
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 4000));
  // A throttled scroll callback or an unrelated image decode can outlast
  // the deadline between iterations. Bound the waits themselves too.
  let stopScrolling = false;
  const revealUntil =
    mode === "reveal" && permitted.length
      ? new Promise<void>((resolve) =>
          setTimeout(() => {
            stopScrolling = true;
            resolve();
          }, 2400),
        )
      : timeout;
  const decode = () =>
    Promise.race([
      Promise.allSettled(
        Array.from(document.images, (image) => {
          if (image.loading === "lazy") image.loading = "eager";
          return image.decode();
        }),
      ),
      revealUntil,
    ]);
  if (mode !== "linked") await decode();
  const start = { left: scrollX, top: scrollY, behavior: "instant" as const };
  let moved = false;
  try {
    for (const image of mode === "reveal" ? images : []) {
      if (location.href !== expectedUrl) return null;
      if (stopScrolling || performance.now() >= deadline) break;
      if (!placeholder(image)) continue;
      const rect = image.getBoundingClientRect();
      if (rect.top < innerHeight && rect.bottom > 0) continue;
      window.scrollBy({ top: rect.top - 16, behavior: "instant" });
      moved = true;
      // Entering the viewport can precede a throttled scroll handler. Move
      // on when the site swaps the source or replaces the image itself.
      const src = image.src;
      let observer: MutationObserver | undefined;
      const changed = new Promise<void>((resolve) => {
        observer = new MutationObserver(() => {
          if (!image.isConnected || image.src !== src || !placeholder(image))
            resolve();
        });
        observer.observe(image.closest("a") ?? image.parentElement ?? image, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["src", "srcset"],
        });
      });
      try {
        await Promise.race([
          changed,
          revealUntil,
          new Promise<void>((resolve) => setTimeout(resolve, 180)),
        ]);
      } finally {
        observer?.disconnect();
      }
    }
    if (moved && location.href === expectedUrl) await decode();
    // A background document may never run its scroll handler. In the
    // temporary tab only, resolve a labelled spacer from one unambiguous
    // lazy source on a photo CDN already used by a decoded peer.
    if (
      permitted.length &&
      mode !== "retry" &&
      location.href === expectedUrl &&
      performance.now() < deadline
    ) {
      const photo = (raw: string) => {
        if (raw.length > 2000) return null;
        const url = URL.parse(raw);
        if (
          !url ||
          url.protocol !== "https:" ||
          url.origin === location.origin ||
          url.username ||
          url.password ||
          url.port ||
          url.search ||
          url.hash ||
          !/^\/[\w~-]+\/[\w./~+-]+\.(?:webp|png|jpe?g|avif)$/iu.test(
            url.pathname,
          )
        )
          return null;
        return url;
      };
      const peerPath = (url: URL) => url.href.split("/");
      const matches = (url: URL, peer: string[]) => {
        const parts = peerPath(url);
        // Same HTTPS origin and directory prefix. Only a single image ID
        // or filename may differ from the resource the page already used.
        return (
          parts.length === peer.length &&
          parts[2] === peer[2] &&
          parts[3] === peer[3] &&
          parts.filter((part, i) => part !== peer[i]).length <= 1
        );
      };
      const peers: string[][] = [];
      for (const image of images) {
        if (peers.length >= 40) break;
        const url = photo(image.currentSrc);
        if (
          url &&
          image.checkVisibility({
            opacityProperty: true,
            visibilityProperty: true,
          }) &&
          image.naturalWidth >= 100 &&
          image.naturalHeight >= 100 &&
          image.alt.trim() &&
          image.closest("a[href]")
        )
          peers.push(peerPath(url));
      }
      const pending: HTMLImageElement[] = [];
      for (const image of images) {
        if (pending.length >= 40 || performance.now() >= deadline) break;
        if (
          !placeholder(image) ||
          !image.alt.trim() ||
          !image.closest("a[href]") ||
          image.srcset ||
          image.closest("picture") ||
          !image.complete ||
          !image.naturalWidth ||
          !image.naturalHeight
        )
          continue;
        const sources = new Set(
          [
            image.dataset.src,
            image.dataset.lazySrc,
            image.dataset.imgurl,
          ].filter(Boolean),
        );
        if (sources.size !== 1) continue;
        const url = photo([...sources][0] ?? "");
        if (
          !url ||
          !permitted.includes(url.href) ||
          !peers.some((peer) => matches(url, peer))
        )
          continue;
        // Changing crossorigin with a live src can request the spacer again.
        image.removeAttribute("src");
        image.referrerPolicy = "no-referrer";
        image.crossOrigin = "anonymous";
        image.src = url.href;
        pending.push(image);
      }
      if (pending.length)
        await Promise.race([
          Promise.allSettled(
            pending.map(async (img) => {
              const src = img.src;
              try {
                await img.decode();
              } catch {
                // A refused anonymous load is not evidence of a product photo.
                if (img.src === src && !img.naturalWidth)
                  img.removeAttribute("src");
              }
            }),
          ),
          timeout,
        ]);
    }
  } finally {
    if (moved && location.href === expectedUrl) window.scrollTo(start);
  }
  if (location.href !== expectedUrl) return null;
  return measure();
}

export async function savePageArchive(
  tabId: number,
  documentId: string,
  href: string,
  allowed: Archive["allowed"],
  permitted: string[],
) {
  // Only retry a missing temporary file. Pin every attempt to the same
  // document and grant without reloading the page.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt && !(await allowed())) return null;
    const [status] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      func: settleImages,
      args: [href, attempt === 0 ? "reveal" : "retry", permitted],
    });
    if (status?.documentId !== documentId || !status.result) return null;
    try {
      const blob = await readArchive(tabId);
      if (!blob) return null;
      const { scale, ...images } = status.result;
      return { blob, images, scale };
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError"))
        throw error;
    }
  }
  return null;
}

function readArchive(tabId: number) {
  // Start reading inside Chrome's callback. By the time a promise resumes,
  // the temporary MHTML file can already be gone.
  return new Promise<Blob | null>((resolve) => {
    chrome.pageCapture.saveAsMHTML({ tabId }, (file) => {
      if (chrome.runtime.lastError || !file?.size) return resolve(null);
      resolve(
        file.arrayBuffer().then((bytes) => {
          return bytes.byteLength === file.size ? new Blob([bytes]) : null;
        }),
      );
    });
  });
}
