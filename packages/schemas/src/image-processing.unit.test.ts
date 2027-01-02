import { describe, expect, it } from "vite-plus/test";

import {
  selectImageDescription,
  selectImageDescriptionEvidence,
} from "./image-processing";

const makeAnalysis = (overrides: {
  description: string;
  inputFingerprint: string;
  preferred?: boolean;
}) => ({
  provider: "openai",
  model: "gpt-test",
  createdAt: "2026-04-01T00:00:00.000Z",
  inputFingerprint: overrides.inputFingerprint,
  preferred: overrides.preferred ?? false,
  result: {
    description: overrides.description,
    cutoutEligibility: "review" as const,
    claims: [],
  },
});

describe("selectImageDescription and selectImageDescriptionEvidence", () => {
  it("prefers member correction over analyses", () => {
    const analysis = makeAnalysis({
      description: "Model prose",
      inputFingerprint: JSON.stringify({ sourceContentHash: "hash-a" }),
      preferred: true,
    });
    expect(
      selectImageDescription(
        [analysis],
        { description: "Member prose" },
        "hash-a",
      ),
    ).toBe("Member prose");
    expect(
      selectImageDescriptionEvidence(
        [analysis],
        { description: "Member prose" },
        "hash-a",
      ),
    ).toMatchObject({
      description: "Member prose",
      authority: "member",
    });
  });

  it("matches current sourceContentHash, picks preferred over first, and ignores malformed fingerprints", () => {
    const analyses = [
      makeAnalysis({
        description: "Malformed",
        inputFingerprint: "{not json",
        preferred: true,
      }),
      makeAnalysis({
        description: "Stale hash",
        inputFingerprint: JSON.stringify({ sourceContentHash: "hash-old" }),
        preferred: true,
      }),
      makeAnalysis({
        description: "First matching",
        inputFingerprint: JSON.stringify({ sourceContentHash: "hash-now" }),
      }),
      makeAnalysis({
        description: "Preferred matching",
        inputFingerprint: JSON.stringify({ sourceContentHash: "hash-now" }),
        preferred: true,
      }),
    ];

    expect(selectImageDescription(analyses, null, "hash-now")).toBe(
      "Preferred matching",
    );
    expect(
      selectImageDescriptionEvidence(analyses, null, "hash-now"),
    ).toMatchObject({
      description: "Preferred matching",
      authority: "model",
    });

    expect(selectImageDescription(analyses, null, null)).toBeNull();
    expect(selectImageDescriptionEvidence(analyses, null, null)).toMatchObject({
      description: null,
      authority: "missing",
    });
  });
});
