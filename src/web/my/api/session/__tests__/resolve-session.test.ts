import { describe, expect, it } from "bun:test";
import { resolveSessionFuzzy, type ResolveSessionDeps } from "../resolve-session";
import { named } from "../../../../../lib/__tests__/named-cases";

const alpha = { pid: 11, sessionId: "s-a", name: "alpha", cwd: "/w/a", online: true, status: "busy", updatedAt: 2 };
const beta = { pid: 12, sessionId: "s-b", name: "beta", cwd: "/w/b", online: false, status: "idle", updatedAt: 1 };

/** Records which reads happened, so the ~1.8s offline scan can be asserted away. */
function deps(live: unknown[], offline: unknown[] = live, over: ResolveSessionDeps = {}) {
  const reads: boolean[] = [];
  const lines: string[] = [];
  return {
    reads,
    lines,
    deps: {
      readSessions: (async (all: boolean) => {
        reads.push(all);
        return all ? offline : live;
      }) as unknown as ResolveSessionDeps["readSessions"],
      findSessionsFuzzy: ((all: any[], target: string) =>
        all.filter((s) => s.name === target || String(s.name).includes(target))) as unknown as ResolveSessionDeps["findSessionsFuzzy"],
      log: (line: string) => void lines.push(line),
      ...over,
    } satisfies ResolveSessionDeps,
  };
}

describe("resolveSessionFuzzy", () => {
  it("reads live sessions only; the slow full scan runs only after no live match", async () => {
    await named("answers from the live read alone when it matches", async () => {
      const h = deps([alpha, beta]);
      const s = await resolveSessionFuzzy("alpha", h.deps);
      expect(s?.pid).toBe(11);
      // The offline scan costs ~1.8s; a live hit must never pay it.
      expect(h.reads).toEqual([false]);
    });
    await named("falls back to the full scan only when the live read matched nothing", async () => {
      const h = deps([], [beta]);
      const s = await resolveSessionFuzzy("beta", h.deps);
      expect(s?.pid).toBe(12);
      expect(h.reads).toEqual([false, true]);
      // The breadcrumb that says the slow scan happened is the one a caller
      // cannot log from the call site.
      expect(h.lines).toContain("resolveSession: no live match, retrying all sessions");
    });
    await named("returns null when neither read matches", async () => {
      const h = deps([], []);
      expect(await resolveSessionFuzzy("nope", h.deps)).toBeNull();
      expect(h.reads).toEqual([false, true]);
      expect(h.lines).toContain("resolveSession: resolved=null");
    });
  });

  it("matches a stale slug the exact resolvers would miss", async () => {
    // Auto-titling renames a session after its URL was minted, which is the
    // whole reason these routes resolve fuzzily.
    const renamed = { ...alpha, name: "Interrupt button on alpha" };
    const h = deps([renamed]);
    expect((await resolveSessionFuzzy("alpha", h.deps))?.pid).toBe(11);
  });

  it("settles multiple hits with pickBestSession", async () => {
    const offlineTwin = { ...alpha, pid: 99, sessionId: "s-c", online: false, updatedAt: 9 };
    const h = deps([offlineTwin, alpha]);
    // Online beats a more recently updated offline session.
    expect((await resolveSessionFuzzy("alpha", h.deps))?.pid).toBe(11);
  });
});
