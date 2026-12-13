import { afterEach, describe, expect, it } from "bun:test";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";
import { stopTurn } from "../../../lib/peer";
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
  /**
   * Run the command in-process with its own deps supplied (e.g. a stubbed turn
   * stop): same output capture as run(), without argv parsing.
   */
  async function runWith(
    deps: NonNullable<Parameters<NonNullable<typeof sessionCommand.create>>[0]>,
    args: Record<string, unknown>,
  ) {
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    let out = "";
    const originalWrite = process.stdout.write;
    const originalLog = console.log;
    const append = (chunk: unknown) => {
      out += typeof chunk === "string" ? chunk : String(chunk);
      return true;
    };
    process.stdout.write = append as typeof process.stdout.write;
    console.log = (...a: unknown[]) => void append(a.map(String).join(" "));
    try {
      const parsed = sessionCommand.inputSchema.parse(args);
      const result = await sessionCommand.create!(deps)(parsed);
      return { out, result };
    } finally {
      process.stdout.write = originalWrite;
      console.log = originalLog;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  }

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

  return { home, sessionsDir, addSession, addOffline, run, runWith };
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

    it("--pause --turn freezes with SIGSTOP only as a last resort, when the stop message cannot be delivered", async () => {
      const h = setup();
      const { pid } = h.addSession("po-turn", "busy");
      // `ps` state "T" is a stopped process, on Linux and macOS alike.
      const isStopped = () => {
        const out = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString();
        return out.trim().startsWith("T");
      };
      const res = await h.run("session", "po-turn", "--pause", "--turn", "--json");
      // The session is a bare `sleep`: no use-code-cli terminal, no messaging
      // socket, so the stop message cannot be delivered and the freeze applies.
      const env = JSON.parse(res.out.slice(res.out.indexOf("{")));
      expect(env.success).toBe(true);
      expect(env.data).toMatchObject({ stopped: true, via: "sigstop", frozen: true });
      expect(env.message).toContain("SIGSTOP as a last resort");
      expect(env.message).toContain("needs Resume");
      // It really was frozen, unlike a stopped turn.
      expect(isStopped()).toBe(true);
      await h.run("session", "po-turn", "--unpause", "--json");
      expect(isStopped()).toBe(false);

      // The plain --pause path is untouched: it still freezes (SIGSTOP).
      // (pauseSession logs debug lines, so parse from the JSON envelope.)
      const frozen = await h.run("session", "po-turn", "--pause", "--json");
      expect(JSON.parse(frozen.out.slice(frozen.out.indexOf("{"))).data.pause).toBe("sigstop");
      expect(isStopped()).toBe(true);
      await h.run("session", "po-turn", "--unpause", "--json");
      expect(isStopped()).toBe(false);
    });

    it("--pause --turn reports an unconfirmed now-abort honestly, without freezing", async () => {
      const h = setup();
      const { home, sessionsDir } = h;
      const { pid } = h.addSession("po-now", "busy");
      // A live messaging socket the CLI can reach: the stop is delivered, but
      // nothing here ever acts on it, so the turn never ends.
      const socketPath = join(home, "po-now.sock");
      const received: string[] = [];
      const server = createServer((sock) => sock.on("data", (d) => received.push(d.toString())));
      await new Promise<void>((r) => server.listen(socketPath, () => r()));
      cleanups.push(() => server.close());
      // The peer token lives next to the session file; deliver() reads it.
      writeFileSync(join(sessionsDir, `${pid}.key`), JSON.stringify({ peerToken: "test-token" }));
      writeFileSync(
        join(sessionsDir, `${pid}.json`),
        JSON.stringify({ pid, sessionId: `session-${pid}`, name: "po-now", cwd: "/w/po-now", status: "busy", messagingSocketPath: socketPath, startedAt: Date.now() - 60_000, updatedAt: Date.now() }),
      );

      // The real stopTurn would then wait out CONFIRM_TIMEOUT_MS watching for
      // an idle state this fixture can never reach; only the confirmation is
      // stubbed, the priority-"now" delivery below stays real.
      const res = await h.runWith(
        {
          stopTurn: (s, deps) =>
            stopTurn(s, { ...deps, confirmStop: async () => false }),
        },
        { target: "po-now", pause: true, turn: true, json: true },
      );

      const env = res.result as { success: boolean; message: string; data: Record<string, unknown> };
      expect(env.success).toBe(true);
      expect(env.data).toMatchObject({ stopped: true, via: "now", confirmed: false, frozen: false });
      // The wording keeps what survives, says a tool finishes first, and never
      // claims the turn was cancelled or discarded.
      expect(env.message).toContain("Aborted the running response");
      expect(env.message).toContain("Work already done is kept; the rest of that response was not generated.");
      expect(env.message).toContain("A tool call that is running finishes first.");
      expect(env.message).toContain("did not go idle");
      expect(env.message).not.toContain("cancelled");
      expect(env.message).not.toContain("discarded");
      // The abort really was delivered: one priority-"now" frame with the marker.
      // The socket round-trip lands on the server's event loop, so wait for it
      // instead of relying on a fixed delay.
      const frameDeadline = Date.now() + 2_000;
      while (received.join("") === "" && Date.now() < frameDeadline) await Bun.sleep(5);
      const frame = received.join("");
      expect(frame).toContain('"priority":"now"');
      expect(frame).toContain("Stopped by pause --turn.");
      // Not frozen: the process was never SIGSTOP'd.
      const stat = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString();
      expect(stat.trim().startsWith("T")).toBe(false);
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
