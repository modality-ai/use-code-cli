import { describe, expect, it } from "bun:test";
import { parseLoginUrl } from "../login-url";
import { eachCase } from "../../../lib/__tests__/named-cases";

describe("parseLoginUrl", () => {
  const visit = "If the browser didn't open, visit: ";
  it("finds the login URL in the CLI's output", () => {
    eachCase<[string, string]>({
      "the visit message": [`${visit}https://claude.ai/oauth/authorize?foo=bar`, "https://claude.ai/oauth/authorize?foo=bar"],
      "in any case": ["IF THE BROWSER DIDN'T OPEN, VISIT: https://example.com/login", "https://example.com/login"],
      "the visit message before another URL": [`see https://other.example.com/a. ${visit}https://example.com/login`, "https://example.com/login"],
      "colours stripped": [`\x1b[32m${visit}https://example.com/login\x1b[0m`, "https://example.com/login"],
      "a hyperlink's hidden URL is not taken": [`\x1b]8;;https://example.com/x\x07click\x1b]8;;\x07 ${visit}https://example.com/login`, "https://example.com/login"],
      "trailing ).": [`${visit}https://example.com/path).`, "https://example.com/path"],
      "trailing ]": [`${visit}https://example.com/path]`, "https://example.com/path"],
      "trailing ,": [`${visit}https://example.com/path,`, "https://example.com/path"],
      "trailing ;": [`${visit}https://example.com/path;`, "https://example.com/path"],
      "query and fragment kept": [`${visit}https://example.com/cb?code=abc&state=xyz#frag`, "https://example.com/cb?code=abc&state=xyz#frag"],
      "any https URL without the message": ["Please open https://auth.example.com/start now", "https://auth.example.com/start"],
      "the first of several": ["open https://first.example.com/a then https://second.example.com/b", "https://first.example.com/a"],
      "http, at the end": ["visit http://localhost:8080/callback", "http://localhost:8080/callback"],
    }, ([text, url]) => expect(parseLoginUrl(text)).toBe(url));
  });

  it("is null when there is no URL to read", () => {
    eachCase({
      empty: "",
      "no url": "no url here",
      "only inside a stripped escape": "\x1b]8;;https://hidden.example.com/x\x07click\x1b]8;;\x07 no url here",
    }, (text) => expect(parseLoginUrl(text)).toBeNull());
  });
});