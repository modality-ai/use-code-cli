import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";
import { sessionCommand } from "../session";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/** A throwaway HOME holding a fake ~/.claude/sessions tree. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), "use-code-cli-"));
  const sessionsDir = join(home, ".claude", "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const sleeps: Bun.Subprocess[] = [];
  cleanups.push(() => {
    // SIGKILL also reaches a SIGSTOP'd process, which SIGTERM never would.
    for (const p of sleeps) p.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  });

  /** Register a live session, backed by a `sleep` so it counts as online. */
  function addSession(name: string, status: string, waitingFor?: string, updatedAt = Date.now()) {
    const proc = Bun.spawn(["sleep", "30"]);
    sleeps.push(proc);
    const sessionId = `session-${proc.pid}`;
    writeFileSync(
      join(sessionsDir, `${proc.pid}.json`),
      JSON.stringify({
        pid: proc.pid,
        sessionId,
        name,
        cwd: `/w/${name}`,
        status,
        ...(waitingFor !== undefined ? { waitingFor } : {}),
        startedAt: Date.now() - 60_000,
        updatedAt,
      }),
    );
    return { sessionId, pid: proc.pid };
  }

  /**
   * Run the CLI in-process. The command resolves HOME at call time, so a
   * temporary HOME is enough to isolate it from the real ~/.claude tree --
   * no child `bun` process (and its ~55ms startup) per invocation.
   */
  async function run(...args: string[]) {
    const previousHome = process.env.HOME;
    process.env.HOME = home;

    let out = "";
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    const originalError = console.error;
    const append = (chunk: unknown) => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    process.stdout.write = append as typeof process.stdout.write;
    console.log = (...a: unknown[]) => void append(a.map(String).join(" "));
    console.error = (...a: unknown[]) => void append(a.map(String).join(" "));

    try {
      const code = await runCli(args);
      return { code, out, err: out };
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
      console.error = originalError;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  }

  /** An offline session: a named transcript whose mtime is its updatedAt. */
  function addOffline(name: string, sessionId: string, updatedAt: number) {
    const dir = join(home, ".claude", "projects", "-w-project");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sessionId}.jsonl`);
    writeFileSync(path, `${JSON.stringify({ type: "custom-title", customTitle: name })}\n`);
    utimesSync(path, updatedAt / 1000, updatedAt / 1000);
    return { sessionId, path };
  }

  return { home, addSession, addOffline, run };
}

/** Run `fn` with HOME pointed at a throwaway tree, restoring it afterwards. */
async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
}

describe("session command", () => {
  it("shows the waiting reason in the state row for a waiting session", async () => {
    const h = setup();
    h.addSession("alpha", "waiting", "permission prompt");

    const res = await h.run("session", "alpha");

    expect(res.code).toBe(0);
    expect(res.out).toContain("waiting — Waiting for approval in the terminal · active");
  });

  it("includes waitingFor in --json data", async () => {
    const h = setup();
    h.addSession("alpha", "waiting", "permission prompt");

    const res = await h.run("session", "alpha", "--json");

    expect(res.code).toBe(0);
    const data = JSON.parse(res.out);
    expect(data.success).toBe(true);
    expect(data.data.waitingFor).toBe("permission prompt");
  });

  it("--json carries the classified waiting wording and stale flag, not just the raw reason", async () => {
    const h = setup();
    h.addSession("alpha", "waiting", "permission prompt", Date.now() - 11 * 60 * 1000);

    const res = await h.run("session", "alpha", "--json");

    expect(res.code).toBe(0);
    const data = JSON.parse(res.out);
    expect([data.data.waitingLabel, data.data.waitingKind, data.data.waitingStale]).toEqual([
      "Waiting for approval in the terminal",
      "permission",
      true,
    ]);
  });

  it("omits the waiting reason when the status is not waiting", async () => {
    const h = setup();
    h.addSession("alpha", "busy", "permission prompt");

    const res = await h.run("session", "alpha");

    expect(res.code).toBe(0);
    expect(res.out).toContain("busy · active");
    expect(res.out).not.toContain("permission prompt");
  });

  it("shows the pty job id next to the pid when the session runs under one", async () => {
    const h = setup();
    const live = h.addSession("alpha", "idle");

    const res = await withHome(h.home, () =>
      sessionCommand.create!({
        findPtyLaunch: async (pid) =>
          pid === live.pid ? { pid: live.pid, jobId: "pty-1-999" } : undefined,
      })({ target: "alpha" } as any),
    );

    expect(res.message).toContain(`pid         ${live.pid} (pty job pty-1-999)`);
    expect(res.data.pty).toEqual({ pid: live.pid, jobId: "pty-1-999" });
  });

  it("keeps the plain pid when the session runs outside a pty job", async () => {
    const h = setup();
    const live = h.addSession("alpha", "idle");

    const res = await withHome(h.home, () =>
      sessionCommand.create!({ findPtyLaunch: async () => undefined })({
        target: "alpha",
      } as any),
    );

    expect(res.message).toContain(`pid         ${live.pid}\n`);
    expect(res.message).not.toContain("pty job");
    expect(res.data.pty).toBeNull();
  });

  it("lists sessionIds, not pids, when a name prefix is ambiguous", async () => {
    const h = setup();
    const a = h.addSession("use-design-05", "idle");
    const b = h.addSession("use-design-06", "idle");

    const res = await h.run("session", "use-design");

    expect(res.code).toBe(1);
    expect(res.out + res.err).toContain('"use-design" is ambiguous');
    expect(res.out + res.err).toContain("use a full name or sessionId");
    expect(res.out + res.err).toContain(`id=${a.sessionId}`);
    expect(res.out + res.err).toContain(`id=${b.sessionId}`);
    expect(res.out + res.err).not.toContain("pid=");
  });

  it("keeps the single-session output and appends duplicate matching ids at the bottom", async () => {
    const h = setup();
    const live = h.addSession("po-dup", "idle");
    const offline = h.addOffline("po-dup", "offline-dup-id", Date.now() - 60_000);

    const res = await h.run("session", "po-dup");

    expect(res.code).toBe(0);
    // Original behavior: the single live session is shown, not an ambiguity error.
    expect(res.out).toContain(`pid`);
    expect(res.out).toContain(live.sessionId);
    expect(res.out).not.toContain("is ambiguous");
    // New section: the other matching id, at the bottom.
    expect(res.out).toContain("Matching session ids:");
    expect(res.out).toContain(offline.sessionId);
    expect(res.out.trimEnd().endsWith(offline.sessionId)).toBe(true);
  });

  it("deletes every session matching a prefix with --delete-all --force", async () => {
    const h = setup();
    const a = h.addSession("po-alpha", "idle");
    const b = h.addSession("po-beta", "idle");
    h.addSession("other", "idle");

    const res = await h.run("session", "po-", "--delete-all", "--force");

    expect(res.code).toBe(0);
    expect(res.out).toContain(`Deleted po-alpha (${a.sessionId})`);
    expect(res.out).toContain(`Deleted po-beta (${b.sessionId})`);
    expect(res.out).not.toContain("other");
  });

  it("treats --all as an alias for --delete-all", async () => {
    const h = setup();
    const a = h.addSession("po-alpha", "idle");

    const res = await h.run("session", "po-", "--delete", "--all", "--force");

    expect(res.code).toBe(0);
    expect(res.out).toContain(`Deleted po-alpha (${a.sessionId})`);
  });

  it("skips online sessions under --delete-all unless --force is given", async () => {
    const h = setup();
    const a = h.addSession("po-alpha", "idle");

    const res = await h.run("session", "po-", "--delete-all");

    expect(res.code).toBe(1);
    const out = res.out + res.err;
    expect(out).toContain("po-alpha");
    expect(out).toContain(`pid ${a.pid}`);
    expect(out).toContain("still active");
    expect(out).toContain("--force");

    const forced = await h.run("session", "po-", "--delete-all", "--force");
    expect(forced.code).toBe(0);
    expect(forced.out).toContain(`Deleted po-alpha (${a.sessionId})`);
  });

  describe("--only-latest", () => {
    const HOUR = 3_600_000;

    it("alone keeps the newest of three offline matches and deletes the two older", async () => {
      const h = setup();
      const old = h.addOffline("po-x-1", "aaaa-1", Date.now() - 3 * HOUR);
      const mid = h.addOffline("po-x-2", "aaaa-2", Date.now() - 2 * HOUR);
      const newest = h.addOffline("po-x-3", "aaaa-3", Date.now() - HOUR);

      const res = await h.run("session", "po-x", "--only-latest");

      expect(res.code).toBe(0);
      expect(res.out).toContain(`Kept latest: po-x-3 (${newest.sessionId}, updated `);
      expect(res.out).toContain(`Deleted po-x-1 (${old.sessionId})`);
      expect(res.out).toContain(`Deleted po-x-2 (${mid.sessionId})`);
      expect([existsSync(old.path), existsSync(mid.path), existsSync(newest.path)]).toEqual([false, false, true]);
    });

    it("keeps an online newest session and deletes older offline ones without --force", async () => {
      const h = setup();
      const old = h.addOffline("po-x-old", "bbbb-1", Date.now() - 2 * HOUR);
      const live = h.addSession("po-x-live", "idle");

      const res = await h.run("session", "po-x", "--only-latest");

      expect(res.code).toBe(0);
      expect(res.out).toContain(`Kept latest: po-x-live (${live.sessionId}`);
      expect(res.out).toContain(`Deleted po-x-old (${old.sessionId})`);
      expect(res.out).not.toContain("skipped");
      expect(existsSync(old.path)).toBe(false);
    });

    it("still skips an older online session without --force and reports it", async () => {
      const h = setup();
      const live = h.addSession("po-x-live", "idle", undefined, Date.now() - 2 * HOUR);
      const newest = h.addOffline("po-x-new", "cccc-1", Date.now() - HOUR);

      const res = await h.run("session", "po-x", "--only-latest");

      expect(res.code).toBe(1);
      expect(res.out).toContain(`Kept latest: po-x-new (${newest.sessionId}`);
      expect(res.out).toContain("still active and skipped");
      expect(res.out).toContain(`po-x-live — still active (pid ${live.pid})`);
      expect(existsSync(newest.path)).toBe(true);
    });

    it("breaks an updatedAt tie on the larger sessionId", async () => {
      const h = setup();
      const at = Date.now() - HOUR;
      const a = h.addOffline("po-x-a", "dddd-1", at);
      const b = h.addOffline("po-x-b", "dddd-2", at);

      const res = await h.run("session", "po-x", "--only-latest", "--json");

      const data = JSON.parse(res.out).data;
      expect(data.kept).toEqual({ sessionId: b.sessionId, name: "po-x-b" });
      expect(data.deleted).toEqual([a.sessionId]);
      expect([existsSync(a.path), existsSync(b.path)]).toEqual([false, true]);
    });

    it("deletes nothing when only one session matches", async () => {
      const h = setup();
      const only = h.addOffline("po-x-only", "eeee-1", Date.now() - HOUR);

      const res = await h.run("session", "po-x", "--only-latest");

      expect(res.code).toBe(0);
      expect(res.out).toContain(`Kept latest: po-x-only (${only.sessionId}`);
      expect(res.out).toContain("No other session matches; nothing deleted.");
      expect(existsSync(only.path)).toBe(true);
    });

    it("is redundant but fine combined with --delete-all or --all", async () => {
      const h = setup();
      const old = h.addOffline("po-x-1", "ffff-1", Date.now() - 2 * HOUR);
      const newest = h.addOffline("po-x-2", "ffff-2", Date.now() - HOUR);

      const res = await h.run("session", "po-x", "--delete-all", "--only-latest", "--all");

      expect(res.code).toBe(0);
      expect(res.out).toContain(`Kept latest: po-x-2 (${newest.sessionId}`);
      expect([existsSync(old.path), existsSync(newest.path)]).toEqual([false, true]);
    });

    it("puts kept, deleted and skipped in the --json envelope", async () => {
      const h = setup();
      const old = h.addOffline("po-x-1", "gggg-1", Date.now() - 2 * HOUR);
      const newest = h.addOffline("po-x-2", "gggg-2", Date.now() - HOUR);

      const res = await h.run("session", "po-x", "--only-latest", "--json");

      expect(res.code).toBe(0);
      const env = JSON.parse(res.out);
      expect(env.success).toBe(true);
      expect(env.data).toEqual({
        deleted: [old.sessionId],
        skipped: [],
        kept: { sessionId: newest.sessionId, name: "po-x-2" },
      });
    });

    it("also finds offline matches next to an online one under plain --delete-all", async () => {
      const h = setup();
      const old = h.addOffline("po-x-old", "hhhh-1", Date.now() - HOUR);
      const live = h.addSession("po-x-live", "idle");

      const res = await h.run("session", "po-x", "--delete-all", "--force");

      expect(res.code).toBe(0);
      expect(res.out).toContain(`Deleted po-x-old (${old.sessionId})`);
      expect(res.out).toContain(`Deleted po-x-live (${live.sessionId})`);
    });
  });
});
