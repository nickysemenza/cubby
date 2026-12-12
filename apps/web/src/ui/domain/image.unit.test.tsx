import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { Image } from "./image";

describe("Image", () => {
  it("swaps to the fallback when the image fails to load", () => {
    render(
      <Image
        src="https://example.com/broken.jpg"
        alt="broken"
        fallback={<span>tile</span>}
        unoptimized
      />,
    );
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByRole("img", { name: "broken" }).tagName).toBe("DIV");
    expect(screen.getByText("tile")).toBeInTheDocument();
  });

  it("keeps a supplied semantic fallback visible until the image loads", () => {
    render(
      <Image
        src="https://example.com/loading.jpg"
        alt="loading"
        loadingFallback={<span>entity icon</span>}
        unoptimized
      />,
    );
    expect(screen.getByText("entity icon")).toBeInTheDocument();
    fireEvent.load(screen.getByRole("img", { name: "loading" }));
    expect(screen.queryByText("entity icon")).toBeNull();
  });

  const BUCKET_SRC = `${__R2_PUBLIC_URL__}/cubby/images/a.jpg`;

  it("previews a small image lazily using the shared transformed popup", async () => {
    render(<Image src={BUCKET_SRC} alt="p" displayWidth={40} />);
    const img = screen.getByRole("img", { name: "p" });
    // 40px rendered → 2× = 80 → snaps up to the 128 rung.
    expect(img.getAttribute("src")).toBe(
      `${__R2_PUBLIC_URL__}/cdn-cgi/image/width=128,quality=80,format=auto,fit=scale-down/cubby/images/a.jpg`,
    );
    expect(img.getAttribute("srcset")).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(img);
    fireEvent.mouseMove(img);
    await waitFor(() =>
      expect(
        document.querySelector('[data-slot="tooltip-content"] img'),
      ).toHaveAttribute(
        "src",
        `${__R2_PUBLIC_URL__}/cdn-cgi/image/width=640,quality=80,format=auto,fit=scale-down/cubby/images/a.jpg`,
      ),
    );
  });

  it("falls back to the original URL once before erroring when a transform fails", () => {
    render(
      <Image
        src={BUCKET_SRC}
        alt="p"
        displayWidth={400}
        fallback={<span>tile</span>}
      />,
    );
    const img = screen.getByRole("img", { name: "p" });
    expect(img.getAttribute("src")).toContain("/cdn-cgi/image/");
    // First error: retry with the original URL, still an <img> (no fallback yet).
    fireEvent.error(img);
    const retried = screen.getByRole("img", { name: "p" });
    expect(retried.getAttribute("src")).toBe(BUCKET_SRC);
    expect(retried.getAttribute("srcset")).toBeNull();
    // Original also fails → fallback tile.
    fireEvent.error(retried);
    expect(screen.getByRole("img", { name: "p" }).tagName).toBe("DIV");
    expect(screen.getByText("tile")).toBeInTheDocument();
  });
});
