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

// Runs only in the temporary inspection tab. Use the browser's own URL
// selection (picture/srcset) and request policy, including for CDN images.
async function settleImages(expectedUrl: string) {
  if (location.href !== expectedUrl) return null;
  const images = Array.from(document.images);
  for (const image of images)
    if (image.loading === "lazy") image.loading = "eager";
  await Promise.race([
    Promise.allSettled(images.map((image) => image.decode())),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]);
  if (location.href !== expectedUrl) return null;
  const all = Array.from(document.images);
  return {
    total: all.length,
    loaded: all.filter((image) => image.complete && image.naturalWidth > 0)
      .length,
  };
}

export async function savePageArchive(
  tabId: number,
  documentId: string,
  href: string,
  allowed: Archive["allowed"],
) {
  // Only retry a missing temporary file. Pin every attempt to the same
  // document and grant without reloading the page.
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt && !(await allowed())) return null;
    const [status] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] },
      func: settleImages,
      args: [href],
    });
    if (status?.documentId !== documentId || !status.result) return null;
    try {
      const blob = await readArchive(tabId);
      return blob ? { blob, images: status.result } : null;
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
