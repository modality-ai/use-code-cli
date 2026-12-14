import { describe, expect, it } from "bun:test";
import { cleanSession } from "../live";

describe("cleanSession", () => {
  it("returns the session unchanged when lastPrompt is not a string", () => {
    const s = { name: "x", status: "idle" } as any;
    expect(cleanSession(s)).toBe(s);
  });

  it("returns null/undefined input unchanged", () => {
    expect(cleanSession(null)).toBeNull();
    expect(cleanSession(undefined)).toBeUndefined();
  });

  it("cleans lastPrompt when it is a string", () => {
    const s = { name: "x", lastPrompt: "  hello <!-- use-code-cli:auto-reply hop=1 id=a -->  " } as any;
    const out = cleanSession(s);
    expect(out).not.toBe(s);
    expect(out.lastPrompt).toBe("hello");
    expect(s.lastPrompt).toBe("  hello <!-- use-code-cli:auto-reply hop=1 id=a -->  ");
  });

  it("preserves other fields", () => {
    const s = { name: "n", sessionId: "sid", hero: "JAMES", status: "busy", cwd: "/tmp", lastPrompt: "p" } as any;
    const out = cleanSession(s);
    expect(out.name).toBe("n");
    expect(out.sessionId).toBe("sid");
    expect(out.hero).toBe("JAMES");
    expect(out.status).toBe("busy");
    expect(out.cwd).toBe("/tmp");
  });
});
describe("fetchSessions shared cache", () => {
  it("two concurrent consumers share one listing", async () => {
    const { clearSessionsCache, fetchSessions } = await import("../live");
    const scripts = await import("../../scripts/index");
    const { spyOn } = await import("bun:test");
    clearSessionsCache();
    let calls = 0;
    const spy = spyOn(scripts.aiTool, "execute").mockImplementation(async () => {
      calls++;
      return { success: true, data: [{ name: "a", sessionId: "s1" }] } as any;
    });
    try {
      const [x, y] = await Promise.all([fetchSessions(), fetchSessions()]);
      expect(calls).toBe(1);
      expect(x[0]?.name).toBe("a");
      expect(y[0]?.name).toBe("a");
    } finally {
      spy.mockRestore();
      clearSessionsCache();
    }
  });

  it("fresh: true bypasses the cached listing and refreshes it", async () => {
    const { clearSessionsCache, fetchSessions } = await import("../live");
    const scripts = await import("../../scripts/index");
    const { spyOn } = await import("bun:test");
    clearSessionsCache();
    let calls = 0;
    const spy = spyOn(scripts.aiTool, "execute").mockImplementation(async () => {
      calls++;
      return { success: true, data: [] } as any;
    });
    try {
      await fetchSessions();
      expect(calls).toBe(1);
      // A request-time read must not see the cached list...
      await fetchSessions({ fresh: true });
      expect(calls).toBe(2);
      // ...and its result replaces the cache for the consumers that follow.
      await fetchSessions();
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
      clearSessionsCache();
    }
  });

  it("refetches after the TTL expires", async () => {
    const { clearSessionsCache, fetchSessions } = await import("../live");
    const scripts = await import("../../scripts/index");
    const { spyOn, setSystemTime } = await import("bun:test");
    clearSessionsCache();
    let calls = 0;
    const spy = spyOn(scripts.aiTool, "execute").mockImplementation(async () => {
      calls++;
      return { success: true, data: [] } as any;
    });
    try {
      await fetchSessions();
      await fetchSessions();
      expect(calls).toBe(1);
      // Jump the clock past the 1s TTL instead of sleeping through it.
      setSystemTime(new Date(Date.now() + 1100));
      await fetchSessions();
      expect(calls).toBe(2);
    } finally {
      setSystemTime();
      spy.mockRestore();
      clearSessionsCache();
    }
  });

  it("does not cache errors", async () => {
    const { clearSessionsCache, fetchSessions } = await import("../live");
    const scripts = await import("../../scripts/index");
    const { spyOn } = await import("bun:test");
    clearSessionsCache();
    let calls = 0;
    const spy = spyOn(scripts.aiTool, "execute").mockImplementation(async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return { success: true, data: [] } as any;
    });
    try {
      await expect(fetchSessions()).rejects.toThrow("boom");
      await fetchSessions();
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
      clearSessionsCache();
    }
  });
});
