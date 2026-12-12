/** Failures: remote receipt pixels never reach the model, tracking pixels cause
 * downloads, a detail retry downloads again, or missing pixels authorize a negative. */
import { runEntityId } from "@cubby/schemas/identifiers";
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import { withAiInputs } from "~/server/ai/evaluation-inputs";
import { MAILBOX_RELEVANCE_FEATURE } from "~/server/ai/policy/features";
import { runStructuredFeature } from "~/server/ai/run-feature";
import type { Database } from "~/server/db";
import { ModelImageInputError } from "~/server/domains/image-processing/service/model-image";

import { normalizeMessage } from "../../repo/gmail/normalize";
import type { GmailProvider } from "../../repo/gmail/types";
import { INLINE_EMAIL_PNG_BASE64 } from "./email-html.fixtures";
import { interpretMailRelevance, type MailRelevance } from "./relevance";

const bytes = Buffer.from(INLINE_EMAIL_PNG_BASE64, "base64");
const provider: GmailProvider = {
  getProfile: async () => ({ historyId: "1" }),
  listMessages: async () => ({}),
  listHistory: async () => ({}),
  getMessage: async () => ({ id: "synthetic-source" }),
  getAttachment: async () => {
    throw new Error("No attachment expected");
  },
};
const original = normalizeMessage("synthetic-mailbox", {
  id: "synthetic-source",
  payload: {
    mimeType: "text/html",
    body: {
      data: Buffer.from(
        '<img src="https://example.test/content.png"><img src="https://example.test/pixel.gif" width="1" height="1">',
      ).toString("base64url"),
    },
  },
});
const imagePorts = () => ({
  fetcher: vi.fn(
    async () =>
      new Response(bytes, { headers: { "content-type": "image/png" } }),
  ),
  prepareImage: vi.fn(
    async (_bytes: Uint8Array, _detail: "standard" | "detail") => ({
      bytes,
      mimeType: "image/png",
    }),
  ),
});

describe("bounded Email image evidence", () => {
  it("supplies content pixels and excludes tracking pixels before accepting a negative", async () => {
    const ports = imagePorts();
    const onEvidence = vi.fn();
    const interpret = vi.fn<MailRelevance>(async () => ({
      classification: "unrelated",
      imageReadability: "sufficient",
    }));
    const result = await interpretMailRelevance(
      provider,
      original,
      interpret,
      true,
      undefined,
      { ...ports, onEvidence },
    );
    expect(result.classification).toBe("unrelated");
    expect(ports.fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(interpret.mock.calls[0]?.[0].messages)).toContain(
      INLINE_EMAIL_PNG_BASE64,
    );
    expect(result.reason).toContain("1/1 content images");
    expect(onEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        supplied: 1,
        candidates: 1,
        complete: true,
        imageReadability: "sufficient",
        detailRetried: false,
        failures: [],
      }),
    );
  });

  it("reuses acquired pixels for one detail retry and keeps a still-unreadable negative uncertain", async () => {
    const ports = imagePorts();
    const onEvidence = vi.fn();
    const interpret = vi.fn<MailRelevance>(async () => ({
      classification: "unrelated",
      imageReadability: "needs_detail",
    }));
    const result = await interpretMailRelevance(
      provider,
      original,
      interpret,
      true,
      undefined,
      { ...ports, onEvidence },
    );
    expect(result.classification).toBe("uncertain");
    expect(interpret).toHaveBeenCalledTimes(2);
    expect(ports.fetcher).toHaveBeenCalledTimes(1);
    expect(onEvidence).toHaveBeenCalledWith(
      expect.objectContaining({
        supplied: 1,
        imageReadability: "needs_detail",
        detailRetried: true,
        rawClassification: "unrelated",
      }),
    );
    expect(ports.prepareImage.mock.calls.map((call) => call[1])).toEqual([
      "standard",
      "detail",
    ]);
  });

  it("preserves a justified positive even when another image remains unreadable", async () => {
    const result = await interpretMailRelevance(
      provider,
      original,
      async () => ({
        classification: "related",
        imageReadability: "unreadable",
      }),
      true,
      undefined,
      imagePorts(),
    );
    expect(result.classification).toBe("related");
  });

  it.each([undefined, "unreadable", "needs_detail"] as const)(
    "guards original image fallbacks when readability is %s",
    async (imageReadability) => {
      const attached = normalizeMessage("synthetic-mailbox", {
        id: "synthetic-source",
        payload: {
          parts: [
            {
              mimeType: "image/png",
              filename: "synthetic.png",
              body: { data: bytes.toString("base64url"), size: bytes.length },
            },
          ],
        },
      });
      const ports = { fetcher: imagePorts().fetcher };
      const result = await interpretMailRelevance(
        provider,
        attached,
        async () => ({ classification: "unrelated", imageReadability }),
        true,
        undefined,
        ports,
      );
      expect(result.classification).toBe("uncertain");
    },
  );

  it("exhausts acquisition after an oversized streaming image instead of downloading the budget again", async () => {
    const ports = imagePorts();
    ports.fetcher.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(3 * 1024 * 1024 + 1));
              controller.close();
            },
          }),
          { headers: { "content-type": "image/png" } },
        ),
    );
    const many = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        mimeType: "text/html",
        body: {
          data: Buffer.from(
            '<img src="https://example.test/a.png"><img src="https://example.test/b.png">',
          ).toString("base64url"),
        },
      },
    });
    const result = await interpretMailRelevance(
      provider,
      many,
      async () => ({ classification: "unrelated" }),
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("uncertain");
    expect(ports.fetcher).toHaveBeenCalledTimes(1);
  });

  it("resolves available CID logos before deciding whether readable mail needs remote pixels", async () => {
    const ports = imagePorts();
    const readable = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        parts: [
          {
            mimeType: "text/html",
            body: {
              data: Buffer.from(
                '<p>Community newsletter: the spring meetup moves to the town hall. Read our latest gardening tips and upcoming events.</p><img src="cid:synthetic-logo"><img src="https://example.test/catalog.png">',
              ).toString("base64url"),
            },
          },
          {
            mimeType: "image/png",
            headers: [{ name: "Content-ID", value: "<synthetic-logo>" }],
            body: { data: bytes.toString("base64url"), size: bytes.length },
          },
        ],
      },
    });
    const result = await interpretMailRelevance(
      provider,
      readable,
      async () => ({
        classification: "unrelated",
        imageReadability: "sufficient",
      }),
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("unrelated");
    expect(ports.fetcher).not.toHaveBeenCalled();
  });

  it("keeps image-input refusals incomplete while preserving independent positive evidence", async () => {
    const attached = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        parts: [
          {
            mimeType: "text/plain",
            body: {
              data: Buffer.from(
                "Order SYN-123 confirmed; paid $42 for two towels.",
              ).toString("base64url"),
            },
          },
          {
            mimeType: "image/png",
            filename: "synthetic.png",
            body: { data: bytes.toString("base64url"), size: bytes.length },
          },
        ],
      },
    });
    const ports = {
      ...imagePorts(),
      prepareImage: vi.fn(async () => {
        throw new ModelImageInputError("Synthetic image input refused");
      }),
    };
    for (const classification of ["related", "unrelated"] as const) {
      const result = await interpretMailRelevance(
        provider,
        attached,
        async () => ({ classification }),
        true,
        undefined,
        ports,
      );
      expect(result.classification).toBe(
        classification === "related" ? "related" : "uncertain",
      );
      expect(result.reason).toContain("Synthetic image input refused");
    }
    ports.prepareImage.mockImplementation(async () => {
      throw new Error("Synthetic execution failure");
    });
    await expect(
      interpretMailRelevance(
        provider,
        attached,
        async () => ({ classification: "unrelated" }),
        true,
        undefined,
        ports,
      ),
    ).rejects.toThrow("Synthetic execution failure");
  });

  it("propagates unexpected runtime failures after successful remote acquisition", async () => {
    const ports = {
      ...imagePorts(),
      prepareImage: vi.fn(async () => {
        throw new Error("Synthetic runtime failure");
      }),
    };
    await expect(
      interpretMailRelevance(
        provider,
        original,
        async () => ({ classification: "unrelated" }),
        true,
        undefined,
        ports,
      ),
    ).rejects.toThrow("Synthetic runtime failure");
  });

  it("caps preparation attempts even when request admission rejects the renditions", async () => {
    const ports = imagePorts();
    ports.prepareImage.mockResolvedValue({
      bytes: Buffer.alloc(128 * 1024),
      mimeType: "image/jpeg",
    });
    const many = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        mimeType: "multipart/mixed",
        parts: Array.from({ length: 12 }, (_, index) => ({
          partId: String(index),
          filename: `synthetic-${index}.png`,
          mimeType: "image/png",
          body: { data: bytes.toString("base64url"), size: bytes.length },
        })),
      },
    });
    const result = await interpretMailRelevance(
      provider,
      many,
      async () => ({
        classification: "unrelated",
        imageReadability: "sufficient",
      }),
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("uncertain");
    expect(ports.prepareImage).toHaveBeenCalledTimes(6);
  });

  it("caps supplied attachment images and keeps the omitted seventh image uncertain", async () => {
    const ports = imagePorts();
    const many = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        mimeType: "multipart/mixed",
        parts: Array.from({ length: 7 }, (_, i) => ({
          partId: String(i),
          filename: `synthetic-${i}.png`,
          mimeType: "image/png",
          body: { data: bytes.toString("base64url"), size: bytes.length },
        })),
      },
    });
    const interpret = vi.fn<MailRelevance>(async () => ({
      classification: "unrelated",
      imageReadability: "sufficient",
    }));
    const result = await interpretMailRelevance(
      provider,
      many,
      interpret,
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("uncertain");
    const request = interpret.mock.calls[0]?.[0];
    expect(JSON.stringify(request).split(INLINE_EMAIL_PNG_BASE64)).toHaveLength(
      7,
    );
    expect(ports.prepareImage).toHaveBeenCalledTimes(6);
  });

  it("refuses private image destinations without fetching or authorizing a negative", async () => {
    const ports = imagePorts();
    const blocked = normalizeMessage("synthetic-mailbox", {
      id: "synthetic-source",
      payload: {
        mimeType: "text/html",
        body: {
          data: Buffer.from(
            '<img src="http://127.0.0.1/private.png">',
          ).toString("base64url"),
        },
      },
    });
    const result = await interpretMailRelevance(
      provider,
      blocked,
      async () => ({
        classification: "unrelated",
        imageReadability: "sufficient",
      }),
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("uncertain");
    expect(ports.fetcher).not.toHaveBeenCalled();
  });

  it("keeps unavailable pixels incomplete and records remote failures without aborting the message", async () => {
    const ports = imagePorts();
    ports.fetcher.mockImplementation(
      async () => new Response(null, { status: 404 }),
    );
    const result = await interpretMailRelevance(
      provider,
      original,
      async () => ({ classification: "unrelated" }),
      true,
      undefined,
      ports,
    );
    expect(result.classification).toBe("uncertain");
    ports.fetcher.mockImplementation(
      async () => new Response("Synthetic outage", { status: 503 }),
    );
    const failed = await interpretMailRelevance(
      provider,
      original,
      async () => ({ classification: "unrelated" }),
      true,
      undefined,
      ports,
    );
    expect(failed.classification).toBe("uncertain");
    expect(failed.reason).toContain("503");
    expect(failed.reason).toContain("Synthetic outage");
  });
});

it("captures ordered relevance requests before detail mutation and retains provider identity", async () => {
  const capture = async (messageId: string) => {
    const ports = imagePorts();
    ports.prepareImage.mockImplementation(async (_bytes, detail) => ({
      bytes:
        detail === "detail"
          ? Buffer.concat([bytes, Buffer.from("detail")])
          : bytes,
      mimeType: "image/png",
    }));
    return withAiInputs(
      true,
      () =>
        interpretMailRelevance(
          provider,
          { ...original, mail: { ...original.mail, messageId } },
          async (request) => {
            await expect(
              runStructuredFeature(MAILBOX_RELEVANCE_FEATURE, request, {
                db: fromPartial<Database>({}),
                runId: runEntityId.parse(
                  "11111111-2222-4333-8444-555555555555",
                ),
                operation: "mailbox-relevance",
              }),
            ).rejects.toThrow(
              "Only field selection supports input-only preparation",
            );
            return {
              classification: "unrelated",
              imageReadability: "needs_detail",
            };
          },
          true,
          undefined,
          ports,
        ),
      { providerFree: true },
    );
  };
  const first = await capture("synthetic-one");
  const replay = await capture("synthetic-one");
  const different = await capture("synthetic-two");
  expect(first.inputs).toHaveLength(2);
  expect(first.inputs[0]?.fingerprint).not.toBe(first.inputs[1]?.fingerprint);
  expect(replay.inputs).toEqual(first.inputs);
  expect(different.inputs).not.toEqual(first.inputs);
});
