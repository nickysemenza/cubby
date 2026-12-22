/**
 * Loads the declared photo of a labelled spacer in a background page that never
 * runs its scroll handler: one unambiguous lazy source on a photo CDN a decoded
 * peer already uses. Chrome serializes this function into the isolated world.
 */
export async function loadLinkedPhotos(
  expectedUrl: string,
  permitted: string[],
) {
  if (location.href !== expectedUrl) return;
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
  const images = Array.from(document.images);
  const timeout = new Promise<void>((resolve) => setTimeout(resolve, 4000));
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
      !/^\/[\w~-]+\/[\w./~+-]+\.(?:webp|png|jpe?g|avif)$/iu.test(url.pathname)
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
    if (pending.length >= 40) break;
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
      [image.dataset.src, image.dataset.lazySrc, image.dataset.imgurl].filter(
        Boolean,
      ),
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
  await Promise.race([
    Promise.allSettled(
      pending.map(async (img) => {
        const src = img.src;
        try {
          await img.decode();
        } catch {
          // A refused anonymous load is not evidence of a product photo.
          if (img.src === src && !img.naturalWidth) img.removeAttribute("src");
        }
      }),
    ),
    timeout,
  ]);
}
