import { describe, expect, it } from "bun:test";
import { validateConfig } from "../route";
import { eachCase } from "../../../../../../../lib/__tests__/named-cases";

const errOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? undefined : r.error);
const configOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? r.config : undefined);

describe("validateConfig", () => {
  it("accepts a full config and one with only po", () => {
    eachCase({
      full: { dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1, updatedAt: null, path: "/p", agentBin: "/bin/claude" },
      "only po": { po: "p" },
    }, (config) => expect(configOf(validateConfig(config))).toEqual(config));
  });

  it("rejects a body that is not an object, a missing po and wrong types", () => {
    const ok = { dir: "d", cwd: "/c", po: "p" };
    eachCase<[body: unknown, error: string | RegExp]>({
      null: [null, /./],
      text: ["x", /./],
      array: [[], /./],
      "no po": [{ dir: "d", cwd: "/c" }, "po is required"],
      dir: [{ ...ok, dir: 1 }, "dir must be a string"],
      cwd: [{ ...ok, cwd: 2 }, "cwd must be a string"],
      "blank po": [{ ...ok, po: " " }, "po must be a non-empty string"],
      sessions: [{ ...ok, sessions: "x" }, "sessions must be a number"],
      active: [{ ...ok, active: NaN }, "active must be a number"],
      updatedAt: [{ ...ok, updatedAt: {} }, "updatedAt must be string, number, or null"],
      path: [{ ...ok, path: 5 }, "path must be a string"],
      agentBin: [{ ...ok, agentBin: 7 }, "agentBin must be a string"],
    }, ([body, error]) => {
      const got = errOf(validateConfig(body));
      if (typeof error === "string") expect(got).toBe(error);
      else expect(got).toMatch(error);
    });
  });
});
