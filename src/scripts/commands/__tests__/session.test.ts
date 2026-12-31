import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";
import { sessionCommand } from "../session";
import { named } from "../../../lib/__tests__/named-cases";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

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

  /**
   * Register a live session, backed by a `sleep` so it counts as online.
   * `models` writes them as assistant turns into the session's transcript.
   */
  function addSession(
    name: string,
    status: string,
    waitingFor?: string,
    updatedAt = Date.now(),
    cwd = `/w/${name}`,
    models?: string[],
  ) {
    const proc = Bun.spawn(["sleep", "30"]);
    sleeps.push(proc);
    const sessionId = `session-${proc.pid}`;
    writeFileSync(
      join(sessionsDir, `${proc.pid}.json`),
      JSON.stringify({
        pid: proc.pid,
        sessionId,
        name,
        cwd,
        status,
        ...(waitingFor !== undefined ? { waitingFor } : {}),
        startedAt: Date.now() - 60_000,
        updatedAt,
      }),
    );
    if (models) {
      const dir = join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, `${sessionId}.jsonl`),
        models.map((m) => JSON.stringify({ type: "assistant", message: { role: "assistant", model: m } })).join("\n") + "\n",
      );
    }
    return { sessionId, pid: proc.pid };
  }

  /**
   * Run the CLI in-process. The command resolves HOME at call time, so a
   * temporary HOME is enough to isolate it from the real ~/.claude tree --
   * no child `bun` process (and its ~55ms startup) per invocation.
   */
  async function run(...args: string[]) {
    const previousHome = process.env.HOME;
    testEnv.set("HOME", home);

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
      if (previousHome === undefined) testEnv.unset("HOME");
      else testEnv.set("HOME", previousHome);
    }
  }

  /**
   * An offline session: a named transcript whose mtime is its updatedAt.
   * `cwd` records a workspace line, so it can mirror a live session's cwd.
   */
  function addOffline(name: string, sessionId: string, updatedAt: number, project = "-w-project", cwd?: string) {
    const dir = join(home, ".claude", "projects", project);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${sessionId}.jsonl`);
    const lines = [JSON.stringify({ type: "custom-title", customTitle: name })];
    if (cwd !== undefined) lines.push(JSON.stringify({ type: "user", cwd }));
    writeFileSync(path, `${lines.join("\n")}\n`);
    utimesSync(path, updatedAt / 1000, updatedAt / 1000);
    return { sessionId, path };
  }

  return { home, addSession, addOffline, run };
}

/** Run `fn` with HOME pointed at a throwaway tree, restoring it afterwards. */
async function withHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME;
  testEnv.set("HOME", home);
  try {
    return await fn();
  } finally {
    if (previousHome === undefined) testEnv.unset("HOME");
    else testEnv.set("HOME", previousHome);
  }
}

const HOUR = 3_600_000;
describe("session command", () => {
  it("--un-needs-you clears an idle session's question, and refuses a real wait", async () => {
    const h = setup();
    const { sessionId } = h.addSession("asks", "idle", undefined, Date.now(), "/w/asks", ["m"]);
    writeFileSync(
      join(h.home, ".claude", "projects", "-w-asks", `${sessionId}.jsonl`),
      JSON.stringify({ type: "assistant", uuid: "reply-1", message: { role: "assistant", content: [{ type: "text", text: "Ship it now?" }] } }) + "\n",
    );
    const asked = async () => JSON.parse((await h.run("session", "asks", "--json")).out).data.asksUser;
    expect(await asked()).toBe("Ship it now?");
    expect((await h.run("session", "asks", "--un-needs-you")).out).toContain("no longer needs you");
    expect(await asked()).toBeNull();

    h.addSession("blocked", "waiting", "permission prompt");
    expect((await h.run("session", "blocked", "--un-needs-you")).out).toContain("answer it there");
  });

  it("the waiting reason is shown and classified, for a waiting session only", async () => {
    await named("shows the waiting reason in the state row for a waiting session", async () => {
      const h = setup();
      h.addSession("alpha", "waiting", "permission prompt");

      const res = await h.run("session", "alpha");

      expect(res.code).toBe(0);
      expect(res.out).toContain("waiting — Waiting for approval in the terminal · active");
    });
    await named("includes waitingFor in --json data", async () => {
      const h = setup();
      h.addSession("alpha", "waiting", "permission prompt");

      const res = await h.run("session", "alpha", "--json");

      expect(res.code).toBe(0);
      const data = JSON.parse(res.out);
      expect(data.success).toBe(true);
      expect(data.data.waitingFor).toBe("permission prompt");
    });
    await named("--json carries the classified waiting wording and stale flag, not just the raw reason", async () => {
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
    await named("omits the waiting reason when the status is not waiting", async () => {
      const h = setup();
      h.addSession("alpha", "busy", "permission prompt");

      const res = await h.run("session", "alpha");

      expect(res.code).toBe(0);
      expect(res.out).toContain("busy · active");
      expect(res.out).not.toContain("permission prompt");
    });
  });

  it("the model of the last turn is shown, and is null when no turn named one", async () => {
    await named("shows the model the session's last turn ran on", async () => {
      const h = setup();
      h.addSession("alpha", "idle", undefined, Date.now(), "/w/alpha", ["claude-sonnet-5-5", "claude-opus-5"]);

      const res = await h.run("session", "alpha");

      expect(res.code).toBe(0);
      expect(res.out).toContain("model       claude-opus-5");
    });
    await named("puts the model in --json data and shows a dash when no turn named one", async () => {
      const h = setup();
      h.addSession("alpha", "idle");
      h.addSession("beta", "idle", undefined, Date.now(), "/w/beta", ["claude-sonnet-5-5"]);

      const alpha = JSON.parse((await h.run("session", "alpha", "--json")).out);
      const beta = JSON.parse((await h.run("session", "beta", "--json")).out);

      expect(alpha.data.model).toBeNull();
      expect(beta.data.model).toBe("claude-sonnet-5-5");
    });
  });

  it("the pty job is shown next to the pid when there is one", async () => {
    await named("shows the pty job id next to the pid when the session runs under one", async () => {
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
    await named("keeps the plain pid when the session runs outside a pty job", async () => {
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

  it("--detail lists same-workspace duplicates for every target kind", async () => {
    await named("with --detail, keeps the single-session output and appends duplicate matching ids at the bottom", async () => {
      const h = setup();
      const live = h.addSession("po-dup", "idle");
      const offline = h.addOffline("po-dup", "offline-dup-id", Date.now() - 60_000, "-w-project", `/w/po-dup`);

      const res = await h.run("session", "po-dup", "--detail");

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
    await named("with --detail, lists only same-workspace duplicates, not the same name in another project", async () => {
      const h = setup();
      h.addSession("po-dup", "idle");
      const local = h.addOffline("po-dup", "local-dup-id", Date.now() - 60_000, "-w-project", "/w/po-dup");
      const elsewhere = h.addOffline("po-dup", "other-project-id", Date.now() - 120_000, "-w-other", "/w/other");

      const res = await h.run("session", "po-dup", "--detail");

      expect(res.code).toBe(0);
      expect(res.out).toContain("Matching session ids:");
      expect(res.out).toContain(local.sessionId);
      expect(res.out).not.toContain(elsewhere.sessionId);
    });
    await named("with --detail, every target kind (full id, name, prefix) lists same-workspace duplicates", async () => {
      const h = setup();
      const live = h.addSession("po-dup", "idle");
      const offline = h.addOffline("po-dup", "offline-dup-id", Date.now() - 60_000, "-w-project", "/w/po-dup");

      for (const target of [live.sessionId, "po-dup", "po-d"]) {
        const res = await withHome(h.home, () =>
          sessionCommand.create!({ findPtyLaunch: async () => undefined })({ target, detail: true } as any),
        );

        expect({ target, ok: res.success }).toEqual({ target, ok: true });
        expect(res.message).toContain("Matching session ids:");
        expect(res.data.duplicateSessionIds).toEqual([offline.sessionId]);
      }
    });
    await named("with --detail and no duplicates, reports an empty list", async () => {
      const h = setup();
      h.addSession("po-solo", "idle");

      const res = await withHome(h.home, () =>
        sessionCommand.create!({ findPtyLaunch: async () => undefined })({ target: "po-solo", detail: true } as any),
      );

      expect(res.success).toBe(true);
      expect(res.message).not.toContain("Matching session ids:");
      expect(res.data.duplicateSessionIds).toEqual([]);
    });
  });

  /** A readSessions spy recording each call's `all` flag. */
  async function countingReadSessions() {
    const { readSessions } = await import("../../../lib/sessions");
    const calls: boolean[] = [];
    const fn = (all: boolean) => {
      calls.push(all);
      return readSessions(all);
    };
    return { calls, fn };
  }

  it("without --detail, never scans every transcript and shows no duplicate section", async () => {
    const h = setup();
    const live = h.addSession("po-dup", "idle");
    h.addOffline("po-dup", "offline-dup-id", Date.now() - 60_000, "-w-project", "/w/po-dup");

    for (const target of [live.sessionId, "po-dup", "po-d"]) {
      const spy = await countingReadSessions();
      const res = await withHome(h.home, () =>
        sessionCommand.create!({ readSessions: spy.fn, findPtyLaunch: async () => undefined })({ target } as any),
      );

      expect({ target, ok: res.success }).toEqual({ target, ok: true });
      expect(res.message).toContain(live.sessionId);
      expect({ target, fullScans: spy.calls.filter(Boolean).length }).toEqual({ target, fullScans: 0 });
      expect(res.message).not.toContain("Matching session ids:");
      // null, not []: the check did not run, which is not the same as "none found".
      expect(res.data.duplicateSessionIds).toBeNull();
    }
  });

  it("opens an offline session's transcript directly for its full sessionId, with its name", async () => {
    const h = setup();
    const offline = h.addOffline("po-gone", "aaaaaaaa-0000-4000-8000-000000000001", Date.now() - 60_000);
    h.addOffline("po-other", "aaaaaaaa-0000-4000-8000-000000000002", Date.now() - 60_000);
    const spy = await countingReadSessions();

    const res = await withHome(h.home, () =>
      sessionCommand.create!({ readSessions: spy.fn })({ target: offline.sessionId } as any),
    );

    expect(res.success).toBe(true);
    expect(res.message).toContain("name        po-gone");
    expect(spy.calls).not.toContain(true);
  });

  it("resolves an offline session by name and by prefix", async () => {
    const h = setup();
    const offline = h.addOffline("po-sleeper", "bbbbbbbb-0000-4000-8000-000000000001", Date.now() - 60_000);
    h.addOffline("other", "bbbbbbbb-0000-4000-8000-000000000002", Date.now() - 60_000);

    for (const target of ["po-sleeper", "po-sl"]) {
      const res = await h.run("session", target);
      expect({ target, code: res.code }).toEqual({ target, code: 0 });
      expect(res.out).toContain(offline.sessionId);
    }
  });

    it("--delete-all --force deletes every match, online and offline, and nothing else", async () => {
    await named("deletes every session matching a prefix with --delete-all --force", async () => {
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
      await named("also finds offline matches next to an online one under plain --delete-all", async () => {
        const h = setup();
        const old = h.addOffline("po-x-old", "hhhh-1", Date.now() - HOUR);
        const live = h.addSession("po-x-live", "idle");

        const res = await h.run("session", "po-x", "--delete-all", "--force");

        expect(res.code).toBe(0);
        expect(res.out).toContain(`Deleted po-x-old (${old.sessionId})`);
        expect(res.out).toContain(`Deleted po-x-live (${live.sessionId})`);
      });
    });

  it("no longer accepts --all as a --delete-all alias (it means 'include offline' on sessions)", async () => {
    const h = setup();
    const a = h.addOffline("po-alpha", "llll-1", Date.now() - 60_000);
    const b = h.addOffline("po-beta", "llll-2", Date.now() - 60_000);

    const res = await h.run("session", "po-", "--delete", "--all", "--force");

    expect(res.code).not.toBe(0);
    expect(res.out + res.err).toContain("Unknown flag --all");
    expect(res.out + res.err).not.toContain("Deleted");
    expect([existsSync(a.path), existsSync(b.path)]).toEqual([true, true]);
  });

  it("--delete refuses an online session and keeps its transcript, unless --force is given", async () => {
    const h = setup();
    const { sessionId } = h.addSession("po-live", "idle", undefined, undefined, "/w/live", ["m"]);
    const transcript = join(h.home, ".claude", "projects", "-w-live", `${sessionId}.jsonl`);
    const refused = await h.run("session", "po-live", "--delete");
    expect(refused.code).toBe(1);
    expect(existsSync(transcript)).toBe(true);
    expect((await h.run("session", "po-live", "--force")).code).toBe(0);
    expect(existsSync(transcript)).toBe(false);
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
    it("--only-latest keeps the newest match and deletes the others", async () => {
      await named("alone keeps the newest of three offline matches and deletes the two older", async () => {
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
      await named("breaks an updatedAt tie on the larger sessionId", async () => {
        const h = setup();
        const at = Date.now() - HOUR;
        const a = h.addOffline("po-x-a", "dddd-1", at);
        const b = h.addOffline("po-x-b", "dddd-2", at);

        const res = await h.run("session", "po-x", "--only-latest", "--json");

        const data = JSON.parse(res.out).data;
        expect(data.kept).toEqual([{ sessionId: b.sessionId, name: "po-x-b", cwd: "-w-project" }]);
        expect(data.deleted).toEqual([a.sessionId]);
        expect([existsSync(a.path), existsSync(b.path)]).toEqual([false, true]);
      });
      await named("deletes nothing when only one session matches", async () => {
        const h = setup();
        const only = h.addOffline("po-x-only", "eeee-1", Date.now() - HOUR);

        const res = await h.run("session", "po-x", "--only-latest");

        expect(res.code).toBe(0);
        expect(res.out).toContain(`Kept latest: po-x-only (${only.sessionId}`);
        expect(res.out).toContain("No other session matches; nothing deleted.");
        expect(existsSync(only.path)).toBe(true);
      });
      await named("is redundant but fine combined with --delete-all", async () => {
        const h = setup();
        const old = h.addOffline("po-x-1", "ffff-1", Date.now() - 2 * HOUR);
        const newest = h.addOffline("po-x-2", "ffff-2", Date.now() - HOUR);

        const res = await h.run("session", "po-x", "--delete-all", "--only-latest");

        expect(res.code).toBe(0);
        expect(res.out).toContain(`Kept latest: po-x-2 (${newest.sessionId}`);
        expect([existsSync(old.path), existsSync(newest.path)]).toEqual([false, true]);
      });
      await named("puts kept, deleted and skipped in the --json envelope", async () => {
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
          kept: [{ sessionId: newest.sessionId, name: "po-x-2", cwd: "-w-project" }],
        });
      });
    });

    it("--only-latest never deletes an online session without --force", async () => {
      await named("keeps an online newest session and deletes older offline ones without --force", async () => {
        const h = setup();
        const old = h.addOffline("po-x-old", "bbbb-1", Date.now() - 2 * HOUR, "-w-po-x", "/w/po-x");
        const live = h.addSession("po-x-live", "idle", undefined, Date.now(), "/w/po-x");

        const res = await h.run("session", "po-x", "--only-latest");

        expect(res.code).toBe(0);
        expect(res.out).toContain(`Kept latest: po-x-live (${live.sessionId}`);
        expect(res.out).toContain(`Deleted po-x-old (${old.sessionId})`);
        expect(res.out).not.toContain("skipped");
        expect(existsSync(old.path)).toBe(false);
      });
      await named("still skips an older online session without --force and reports it", async () => {
        const h = setup();
        const live = h.addSession("po-x-live", "idle", undefined, Date.now() - 2 * HOUR, "/w/po-x");
        const newest = h.addOffline("po-x-new", "cccc-1", Date.now() - HOUR, "-w-po-x", "/w/po-x");

        const res = await h.run("session", "po-x", "--only-latest");

        expect(res.code).toBe(1);
        expect(res.out).toContain(`Kept latest: po-x-new (${newest.sessionId}`);
        expect(res.out).toContain("still active and skipped");
        expect(res.out).toContain(`po-x-live — still active (pid ${live.pid})`);
        expect(existsSync(newest.path)).toBe(true);
      });
    });

    it("--only-latest with a full sessionId keeps that session and its online duplicates", async () => {
      await named("with a full sessionId keeps that session (even if not newest) and deletes its same-name duplicates", async () => {
        const h = setup();
        const target = h.addOffline("po-x", "iiii-target", Date.now() - 2 * HOUR);
        const newer = h.addOffline("po-x", "iiii-newer", Date.now() - HOUR);
        // Same name in another workspace is a different project: never touched.
        const elsewhere = h.addOffline("po-x", "iiii-elsewhere", Date.now() - 3 * HOUR, "-w-other");

        const res = await h.run("session", target.sessionId, "--only-latest");

        expect(res.code).toBe(0);
        expect(res.out).toContain(`Kept: po-x (${target.sessionId}, updated `);
        expect(res.out).toContain(`Deleted po-x (${newer.sessionId})`);
        expect(res.out).not.toContain(elsewhere.sessionId);
        expect([existsSync(target.path), existsSync(newer.path), existsSync(elsewhere.path)]).toEqual([
          true,
          false,
          true,
        ]);
      });
      await named("with a full sessionId skips online duplicates unless --force is given", async () => {
        const h = setup();
        const live = h.addSession("po-y", "idle", undefined, Date.now());
        const target = h.addOffline("po-y", "jjjj-target", Date.now() - HOUR, "-w-project", `/w/po-y`);

        const res = await h.run("session", target.sessionId, "--only-latest");

        expect(res.code).toBe(1);
        expect(res.out).toContain(`Kept: po-y (${target.sessionId}`);
        expect(res.out).toContain(`po-y — still active (pid ${live.pid})`);
        expect(existsSync(target.path)).toBe(true);
      });
    });

    it("keeps the newest per project and never deletes across projects", async () => {
      const h = setup();
      const aOld = h.addOffline("po-x", "kkkk-a-old", Date.now() - 4 * HOUR, "-w-a", "/w/a");
      const aNew = h.addOffline("po-x", "kkkk-a-new", Date.now() - 3 * HOUR, "-w-a", "/w/a");
      const bOld = h.addOffline("po-x", "kkkk-b-old", Date.now() - 2 * HOUR, "-w-b", "/w/b");
      const bNew = h.addOffline("po-x", "kkkk-b-new", Date.now() - HOUR, "-w-b", "/w/b");

      const res = await h.run("session", "po-x", "--only-latest", "--json");

      expect(res.code).toBe(0);
      const env = JSON.parse(res.out);
      expect([...env.data.deleted].sort()).toEqual([aOld.sessionId, bOld.sessionId].sort());
      expect(env.data.kept).toEqual(
        expect.arrayContaining([
          { sessionId: aNew.sessionId, name: "po-x", cwd: "/w/a" },
          { sessionId: bNew.sessionId, name: "po-x", cwd: "/w/b" },
        ]),
      );
      // Project /w/a's newest is older than everything in /w/b, and still survives.
      expect([existsSync(aOld.path), existsSync(aNew.path), existsSync(bOld.path), existsSync(bNew.path)]).toEqual([
        false,
        true,
        false,
        true,
      ]);
      // Every line names its project once several are involved.
      expect(env.message).toContain(`Kept latest in /w/a: po-x (${aNew.sessionId}`);
      expect(env.message).toContain(`Deleted po-x (${bOld.sessionId}) in /w/b.`);
    });
  });
});
