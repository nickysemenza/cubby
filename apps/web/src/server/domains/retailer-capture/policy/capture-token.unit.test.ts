import { describe, expect, it } from "vite-plus/test";

import {
  connectionCode,
  mintCaptureToken,
  parseConnectionCode,
  presentedCaptureToken,
} from "./capture-token";

describe("capture token", () => {
  it("round-trips a connection code and reads only its own scheme", () => {
    const token = mintCaptureToken();
    const code = connectionCode("https://cubby.example.test", token);
    expect(parseConnectionCode(code)).toEqual({
      origin: "https://cubby.example.test",
      token,
    });
    expect(parseConnectionCode(`${code}.extra`)).toBeNull();
    expect(
      presentedCaptureToken(
        new Headers({ authorization: `CubbyCapture ${token}` }),
      ),
    ).toBe(token);
    expect(
      presentedCaptureToken(new Headers({ authorization: `Bearer ${token}` })),
    ).toBeNull();
  });
});
