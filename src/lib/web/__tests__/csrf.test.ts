import { describe, expect, it } from "bun:test";
import { isCsrfSafe } from "../auth";
import { inTurn } from "../../__tests__/named-cases";

describe("isCsrfSafe", () => {
  it("isCsrfSafe: no origin or the same one, nothing else", () => inTurn({
    "allows requests with no Origin header (non-browser clients)": () => {
      expect(isCsrfSafe(null, "http://127.0.0.1:3000/my/api/session/interrupt")).toBe(true);
    },
    "allows same-origin requests": () => {
      expect(isCsrfSafe("http://127.0.0.1:3000", "http://127.0.0.1:3000/my/api/pty/input")).toBe(true);
      expect(isCsrfSafe("https://my-tunnel.example.com", "https://my-tunnel.example.com/my/api/x")).toBe(true);
    },
    "rejects cross-origin requests": () => {
      expect(isCsrfSafe("https://evil.example.com", "http://127.0.0.1:3000/my/api/session/interrupt")).toBe(false);
    },
    "rejects garbage Origin values": () => {
      expect(isCsrfSafe("not a url", "http://127.0.0.1:3000/my/api/x")).toBe(false);
    },
  }));
});
