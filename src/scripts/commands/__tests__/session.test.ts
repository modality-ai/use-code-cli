import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";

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
  function addSession(name: string, status: string, waitingFor?: string) {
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
        updatedAt: Date.now(),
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

  return { addSession, run };
}

describe("session command", () => {
  it("shows the waiting reason in the state row for a waiting session", async () => {
    const h = setup();
    h.addSession("alpha", "waiting", "permission prompt");

    const res = await h.run("session", "alpha");

    expect(res.code).toBe(0);
    expect(res.out).toContain("waiting — permission prompt · active");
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
});
