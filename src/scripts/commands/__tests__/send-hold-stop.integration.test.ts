import { afterEach, describe, expect, it } from "bun:test";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stopTurn } from "../../../lib/peer";
import { enqueueHold, listPending } from "../../../lib/send-hold";
import { interruptTarget } from "../../../lib/session-interrupt";
import { sendHoldCommand } from "../send-hold";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/**
 * End-to-end coverage of `send-hold --stop` against real processes: the stop
 * ladder's last two rungs, and the queue it throws away. These used to run
 * against the session command's old turn-stop flag, which no longer exists -
 * there is one stop path now and nothing that resumes anything over it.
 */

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

/**
 * A throwaway HOME holding a fake ~/.claude/sessions tree. The hold queue lives
 * under ~/.use-code-cli, which is derived from HOME too, so this isolates the
 * queue as well - no test ever touches the real state dir.
 */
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
  function addSession(name: string, status: string, extra: Record<string, unknown> = {}) {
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
        startedAt: Date.now() - 60_000,
        updatedAt: Date.now(),
        ...extra,
      }),
    );
    return { sessionId, pid: proc.pid };
  }

  /** Run the command in-process under the temporary HOME. */
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    const previousHome = process.env.HOME;
    testEnv.set("HOME", home);
    const originalLog = console.log;
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = originalLog;
      if (previousHome === undefined) testEnv.unset("HOME");
      else testEnv.set("HOME", previousHome);
    }
  }

  const isStopped = (pid: number) =>
    // `ps` state "T" is a stopped process, on Linux and macOS alike.
    Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]).stdout.toString().trim().startsWith("T");

  return { home, sessionsDir, addSession, run, isStopped };
}

describe("send-hold --stop end to end", () => {
  it("freezes with SIGSTOP only as a last resort, and says the next message thaws it", async () => {
    const h = setup();
    const { pid } = h.addSession("po-turn", "busy");
    const result: any = await h.run(() =>
      (sendHoldCommand.create as any)({})({ stop: true, drain: false, target: "po-turn" }),
    );
    // The session is a bare `sleep`: no use-code-cli terminal, no messaging
    // socket, so the stop message cannot be delivered - not on the "now" rung
    // and not on the retry through the freeze either - and SIGSTOP stands.
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ stopped: true, via: "sigstop", frozen: true });
    expect(result.message).toContain("SIGSTOP as a last resort");
    // Nothing resumes it any more, so the message has to name what does.
    expect(result.message).toContain("thaws it on delivery");
    expect(result.message).not.toContain("Resume");
    expect(h.isStopped(pid)).toBe(true);
  });

  it("discards the held queue, so the next message is the only thing left to run", async () => {
    const h = setup();
    const { pid, sessionId } = h.addSession("po-queue", "busy");
    await h.run(async () => {
      await enqueueHold({ targetPid: pid, targetSessionId: sessionId, targetName: "po-queue", body: "typed ahead" });
      await enqueueHold({ targetPid: pid, targetSessionId: sessionId, targetName: "po-queue", body: "and again" });
      expect((await listPending(pid)).length).toBe(2);

      const result = await (sendHoldCommand.create as any)({})({ stop: true, drain: false, target: "po-queue" });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ discarded: 2 });
      expect(result.message).toContain("Discarded 2 queued messages.");
      // The whole promise of an interrupt: what you send next is what runs next.
      expect(await listPending(pid)).toEqual([]);
    });
  });

  it("reports an unconfirmed now-abort honestly, without freezing", async () => {
    const h = setup();
    const { pid } = h.addSession("po-now", "busy");
    // A live messaging socket the CLI can reach: the stop is delivered, but
    // nothing here ever acts on it, so the turn never ends.
    const socketPath = join(h.home, "po-now.sock");
    const received: string[] = [];
    const server = createServer((sock) => sock.on("data", (d) => received.push(d.toString())));
    await new Promise<void>((r) => server.listen(socketPath, () => r()));
    cleanups.push(() => server.close());
    // The peer token lives next to the session file; deliver() reads it.
    writeFileSync(join(h.sessionsDir, `${pid}.key`), JSON.stringify({ peerToken: "test-token" }));
    writeFileSync(
      join(h.sessionsDir, `${pid}.json`),
      JSON.stringify({ pid, sessionId: `session-${pid}`, name: "po-now", cwd: "/w/po-now", status: "busy", messagingSocketPath: socketPath, startedAt: Date.now() - 60_000, updatedAt: Date.now() }),
    );

    const result: any = await h.run(() =>
      (sendHoldCommand.create as any)({
        // The real stopTurn would wait out CONFIRM_TIMEOUT_MS watching for an
        // idle state this fixture can never reach; only the confirmation is
        // stubbed, the priority-"now" delivery below stays real.
        interruptTarget: (s: any) =>
          interruptTarget(s, { stopTurn: (live, deps) => stopTurn(live, { ...deps, confirmStop: async () => false }) }),
      })({ stop: true, drain: false, target: "po-now" }),
    );

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ stopped: true, via: "now", confirmed: false, frozen: false });
    // The wording keeps what survives, says a tool finishes first, and never
    // claims the turn was cancelled or discarded.
    expect(result.message).toContain("Aborted the running response");
    expect(result.message).toContain("Work already done is kept; the rest of that response was not generated.");
    expect(result.message).toContain("A tool call that is running finishes first.");
    expect(result.message).toContain("did not go idle");
    expect(result.message).not.toContain("cancelled");
    // The abort really was delivered: one priority-"now" frame with the marker.
    // The socket round-trip lands on the server's event loop, so wait for it
    // instead of relying on a fixed delay.
    const frameDeadline = Date.now() + 2_000;
    while (received.join("") === "" && Date.now() < frameDeadline) await Bun.sleep(5);
    const frame = received.join("");
    expect(frame).toContain('"priority":"now"');
    expect(frame).toContain("Interrupted by the user.");
    // Not frozen: the process was never SIGSTOP'd.
    expect(h.isStopped(pid)).toBe(false);
  });
});
