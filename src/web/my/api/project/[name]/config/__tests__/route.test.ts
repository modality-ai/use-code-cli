import { describe, expect, it } from "bun:test";
import { validateConfig } from "../route";

const errOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? undefined : r.error);
const configOf = (r: ReturnType<typeof validateConfig>) => (r.ok ? r.config : undefined);

describe("validateConfig", () => {
  it("rejects non-object body", () => {
    expect(validateConfig(null).ok).toBe(false);
    expect(validateConfig("x").ok).toBe(false);
    expect(validateConfig([]).ok).toBe(false);
  });

  it("requires po", () => {
    expect(errOf(validateConfig({ dir: "d", cwd: "/c" }))).toBe("po is required");
  });

  it("accepts a valid full config", () => {
    const r = validateConfig({ dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1, updatedAt: null, path: "/p", agentBin: "/bin/claude" });
    expect(r.ok).toBe(true);
    expect(configOf(r)).toEqual({ dir: "d", cwd: "/c", po: "po-x", sessions: 2, active: 1, updatedAt: null, path: "/p", agentBin: "/bin/claude" });
  });

  it("rejects wrong types", () => {
    expect(errOf(validateConfig({ dir: 1, cwd: "/c", po: "p" }))).toBe("dir must be a string");
    expect(errOf(validateConfig({ dir: "d", cwd: 2, po: "p" }))).toBe("cwd must be a string");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: " " }))).toBe("po must be a non-empty string");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: "p", sessions: "x" }))).toBe("sessions must be a number");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: "p", active: NaN }))).toBe("active must be a number");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: "p", updatedAt: {} }))).toBe("updatedAt must be string, number, or null");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: "p", path: 5 }))).toBe("path must be a string");
    expect(errOf(validateConfig({ dir: "d", cwd: "/c", po: "p", agentBin: 7 }))).toBe("agentBin must be a string");
  });

  it("accepts partial config with only required fields", () => {
    const r = validateConfig({ po: "p" });
    expect(r.ok).toBe(true);
    expect(configOf(r)).toEqual({ po: "p" });
  });
});
