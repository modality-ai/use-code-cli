import { describe, expect, it } from "bun:test";
import { parseOAuthExpiry } from "../route";
import { eachCase } from "../../../../lib/__tests__/named-cases";

function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

describe("parseOAuthExpiry", () => {
  const jwt = (payload: unknown) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.sig`;
  const oauth = (claudeAiOauth: unknown) => JSON.stringify({ claudeAiOauth });

  it("reads expiresAt, else the token's exp, as an ISO string", () => {
    const ms = Date.UTC(2026, 0, 1, 0, 0, 0);
    const exp = 1700000000;
    eachCase<[string, string]>({
      "a number": [oauth({ expiresAt: ms }), "2026-01-01T00:00:00.000Z"],
      "a string": [oauth({ expiresAt: "2026-06-15T12:00:00.000Z" }), "2026-06-15T12:00:00.000Z"],
      "the JWT exp claim": [oauth({ accessToken: jwt({ exp }) }), new Date(exp * 1000).toISOString()],
      "expiresAt before the JWT": [oauth({ expiresAt: ms, accessToken: jwt({ exp }) }), "2026-01-01T00:00:00.000Z"],
    }, ([raw, iso]) => expect(parseOAuthExpiry(raw)).toBe(iso));
  });

  it("is null when neither can be read", () => {
    eachCase({
      empty: "",
      "not JSON": "not json",
      "no claudeAiOauth": JSON.stringify({ foo: "bar" }),
      "not a date": oauth({ expiresAt: "not-a-date" }),
      "a token that is not three parts": oauth({ accessToken: "not.a.jwt.with.extra" }),
      "a token whose payload is not base64 JSON": oauth({ accessToken: "aaa.!!!invalid!!!.bbb" }),
    }, (raw) => expect(parseOAuthExpiry(raw)).toBeNull());
  });
});
