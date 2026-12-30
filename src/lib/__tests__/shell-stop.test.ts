import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childPids, ownPids, processArgs, processFacts, stdoutFile } from "../process-info";
import { stopCommand } from "../session-shells";
import { stopShell, stopState, UNCERTAIN } from "../shell-stop";
import { ShellTracker } from "../shell-tracker";
import { useCodeCliDir } from "../state-paths";
import { inTurn } from "./named-cases";
import { fakeTime, quickSleep, skippingClock, soon } from "./quick-time";
import { shellSession } from "./shell-session";

let s: ReturnType<typeof shellSession>;
let id: string;
let ids = 0;
const next = () => { s = shellSession(); id = `stop-${++ids}`; };
let clock: ReturnType<typeof skippingClock>;
let realSleep: () => void;
/** What ran before the test is none of its processes. */
let before: Set<number>;
const newPids = () => ownPids().filter((pid) => !before.has(pid));
/** The real processes, without the hundreds from before the test: every look at those takes 2 ms. */
const table = { self: process.pid, ownPids: newPids, facts: processFacts, stdout: stdoutFile, kill: (pid: number, signal: NodeJS.Signals) => void process.kill(pid, signal) };
const stopReal = (id: string, run: Parameters<typeof shellOf>[0], options: { termMs?: number; killMs?: number } = {}) => stopShell(id, shellOf(run), process.pid, { table, ...options });
beforeEach(() => { next(); clock = skippingClock(); realSleep = quickSleep(); before = new Set(ownPids()); });
afterEach(() => { s.end(); realSleep(); clock.restore(); });
const cases = (all: Record<string, () => unknown>) => inTurn(all, () => { s.end(); next(); });

const shellOf = (run: { file: string; proc: Bun.Subprocess }) => ({ pid: run.proc.pid, file: run.file });
const QUICK = { termMs: 300, killMs: 1_500 };
const text = (file: string) => readFileSync(file, "utf8");
/** The running `sleep`s with these times: every test has its own. */
const sleeps = (...times: string[]) => newPids().filter((pid) => { const a = processArgs(pid); return a?.length === 2 && a[0]!.endsWith("sleep") && times.includes(a[1]!); });
/** Leaves its parent and its login session (setsid, by its number: loading POSIX for it takes 5 ms), but still writes to the output. */
const SETSID = process.platform === "darwin" ? 147 : 112;
const away = (time: string) => `perl -e 'fork and exit; syscall(${SETSID}); exec "sleep", "${time}"'`;

describe("stopShell", () => {
  it("ends all of one command: its next part, its children, one that detached itself; and nothing else", async () => {
    // Times of this run only: a run that was cut short may have left some behind.
    const t = (n: number) => `${n}.${process.pid}`;
    const mine = await s.run(`(sleep ${t(71)} >/dev/null 2>&1 &); ${away(t(72))}; sleep ${t(73)}; echo next; sleep ${t(74)}`);
    const other = await s.run(`${away(t(81))}; sleep ${t(82)}`);
    await soon(() => sleeps(t(71), t(72), t(73), t(81), t(82)).length === 5);
    const [one, two] = [stopShell(id, shellOf(mine), process.pid), stopShell(id, shellOf(mine), process.pid)];
    expect(two).toBe(one);
    expect(await one).toEqual({ stopped: true });
    expect([sleeps(t(71), t(72), t(73), t(74)), text(mine.file).includes("next")]).toEqual([[], false]);
    expect([sleeps(t(81), t(82)).length, processFacts(other.proc.pid) !== undefined]).toEqual([2, true]);
    await stopReal(`${id}-other`, other);
  });

  it("lets a command end by itself, and forces one that does not, with the child it started meanwhile", () =>
    cases({
      "saves its work": async () => {
        const run = await s.run(`trap 'sleep 0.002; echo saved; exit 0' TERM; echo up; while true; do sleep 0.001; done`);
        await soon(() => text(run.file) === "up\n");
        // The shell itself gets the signal first: the trap is in it.
        expect(await stopReal(id, run)).toEqual({ stopped: true });
        expect(text(run.file)).toBe("up\nsaved\n");
      },
      "starts one more process when it is told to end": async () => {
        const run = await s.run(`trap 'sleep 77; exit 0' TERM; echo up; while true; do sleep 0.001; done`);
        await soon(() => text(run.file) === "up\n");
        const start = Date.now();
        // A child that is not `sleep` yet, but still a copy of its shell, has the shell's trap: it would swallow the
        // signal. The real 100 ms between two looks are longer than that; here it is shown once it is `sleep`.
        const args = (pid: number) => processArgs(pid)?.join(" ");
        const shellArgs = args(run.proc.pid);
        const started = () => newPids().filter((pid) => pid === run.proc.pid || args(pid) !== shellArgs);
        expect(await stopShell(id, shellOf(run), process.pid, { table: { ...table, ownPids: started } })).toEqual({ stopped: true });
        expect(Date.now() - start).toBeLessThan(2_000);
      },
      "ignores the signal": async () => {
        const run = await s.run(`/bin/bash -c 'trap "" TERM; while true; do perl -e "sleep 73"; done'`);
        await soon(() => childPids(run.proc.pid).some((p) => childPids(p).length > 0));
        const all = newPids().filter((p) => processFacts(p)?.sid === run.proc.pid);
        expect(all.length).toBeGreaterThan(2);
        const stopping = stopReal(id, run, QUICK);
        clock.skip(QUICK.termMs);
        expect(await stopping).toEqual({ stopped: true });
        expect(newPids().filter((p) => processFacts(p)?.sid === run.proc.pid)).toEqual([]);
      },
    }));

  describe("with a faked process table", () => {
    /** Server 50 and session 100 are children of terminal 20; shell 200 runs 201. */
    type Row = { ppid: number; sid: number; start?: string; file?: string };
    const run = async (more: Record<number, Row>, change?: (rows: Map<number, Row>, sent: string[]) => void, file: string | null = "/out"): Promise<[string | true, string[]]> => {
      const rows = new Map<number, Row>(Object.entries({
        1: { ppid: 0, sid: 1 }, 20: { ppid: 1, sid: 20 }, 50: { ppid: 20, sid: 20 }, 100: { ppid: 20, sid: 100 },
        200: { ppid: 100, sid: 200, file: "/out" }, 201: { ppid: 200, sid: 200, file: "/out" }, ...more,
      }).map(([pid, row]) => [Number(pid), row]));
      const sent: string[] = [];
      const realTime = fakeTime();
      const answer = await stopShell(id, { pid: 200, file }, 100, {
        termMs: 150, killMs: 250,
        table: {
          self: 50,
          ownPids: () => [...rows.keys()],
          facts: (pid) => { const f = rows.get(pid); return f && { ...f, start: f.start ?? "then" }; },
          stdout: (pid) => rows.get(pid)?.file,
          kill: (pid, signal) => { sent.push(`${signal} ${pid}`); if (change) change(rows, sent); else rows.delete(pid); },
        },
      }).finally(realTime);
      return [answer.stopped ? (answer.spared?.join() ?? true) : answer.reason, sent];
    };

    /** The process that got the last signal ends. */
    const ends = (rows: Map<number, Row>, sent: string[]) => void rows.delete(Number(sent.at(-1)!.split(" ")[1]));

    it("the session, this server, their parents and pid 1 never get a signal", () =>
      cases({
        "the command alone": async () => expect(await run({})).toEqual([true, ["SIGTERM 200", "SIGTERM 201"]]),
        "with a child in a login session of its own that writes elsewhere": async () =>
          expect(await run({ 202: { ppid: 201, sid: 202, file: "/else" } })).toEqual([true, ["SIGTERM 200", "SIGTERM 201", "SIGTERM 202"]]),
        "it runs this server": async () => expect(await run({ 50: { ppid: 201, sid: 200 } })).toEqual(["This command runs use-code-cli itself.", []]),
        "a parent of the server writes to its file": async () => expect(await run({ 20: { ppid: 1, sid: 20, file: "/out" } })).toEqual([UNCERTAIN, []]),
        "the session writes to its file": async () => expect(await run({ 100: { ppid: 20, sid: 100, file: "/out" } })).toEqual([UNCERTAIN, []]),
        "pid 1 does": async () => expect(await run({ 1: { ppid: 0, sid: 1, file: "/out" } })).toEqual([UNCERTAIN, []]),
        "one of them only later: left alone, and told": async () =>
          expect(await run({}, (rows, sent) => { ends(rows, sent); for (const pid of [1, 20, 50, 100]) rows.get(pid)!.file = "/out"; })).toEqual(["1,20,50,100", ["SIGTERM 200", "SIGTERM 201"]]),
      }));

    it("a file that the tracker did not prove finds nobody", () => {
      const others = { 300: { ppid: 1, sid: 300, file: "/dev/null" }, 301: { ppid: 1, sid: 301, file: "/dev/null" } };
      const silent = { 200: { ppid: 100, sid: 200, file: "/dev/null" } };
      return cases({
        "its shell writes elsewhere by now": async () => expect(await run({ ...others, ...silent })).toEqual([UNCERTAIN, []]),
        "a Monitor has none": async () => expect(await run({ ...others, ...silent }, undefined, null)).toEqual([true, ["SIGTERM 200", "SIGTERM 201"]]),
      });
    });

    it("a number that is another process by now gets no signal, whichever signal it is", () => {
      const other = (ppid = 1, sid = 9) => ({ ppid, sid, start: "now" });
      return cases({
        "before the first": async () =>
          expect(await run({}, (rows) => { rows.delete(200); rows.set(201, other()); })).toEqual([true, ["SIGTERM 200"]]),
        "before the forced one": async () =>
          expect(await run({ 202: { ppid: 200, sid: 200 } }, (rows, sent) => { if (sent.at(-1) === "SIGKILL 200") for (const pid of [200, 201, 202]) rows.set(pid, other()); }))
            .toEqual([true, ["SIGTERM 200", "SIGTERM 201", "SIGTERM 202", "SIGKILL 200"]]),
        "the shell's, with its own children and login session": async () =>
          expect(await run({}, (rows, sent) => { ends(rows, sent); if (rows.has(201)) return; rows.set(200, other(1, 200)); rows.set(300, other(200, 200)); })).toEqual([true, ["SIGTERM 200", "SIGTERM 201"]]),
        "the shell's was, for a moment, and left a child": async () =>
          expect(await run({}, (rows, sent) => { ends(rows, sent); if (!rows.has(201)) rows.set(300, other(1, 200)); })).toEqual([true, ["SIGTERM 200", "SIGTERM 201"]]),
        "a child's, with a child of its own": async () =>
          expect(await run({}, (rows) => { rows.delete(200); rows.set(201, other()); rows.set(300, other(201)); })).toEqual([true, ["SIGTERM 200"]]),
      });
    });

    it("finds what the command starts while it is stopped, also under a child with a login session of its own", async () => {
      const start = (rows: Map<number, Row>, sent: string[]) => {
        if (sent.at(-1) === "SIGTERM 202") rows.set(300, { ppid: 202, sid: 202 }).set(301, { ppid: 1, sid: 200 });
        else if (sent.at(-1) !== "SIGTERM 201") ends(rows, sent);
      };
      expect(await run({ 202: { ppid: 201, sid: 202 } }, start)).toEqual([true, ["SIGTERM 200", "SIGTERM 201", "SIGTERM 202", "SIGTERM 300", "SIGTERM 301", "SIGKILL 201", "SIGKILL 202"]]);
    });

    it("says how many are left, and that a command has already ended", async () => {
      const [reason, sent] = await run({}, () => {});
      expect([reason, new Set(sent)]).toEqual(["2 of its processes still run.", new Set(["SIGTERM 200", "SIGTERM 201", "SIGKILL 200", "SIGKILL 201"])]);
      expect(await stopShell(id, { pid: 999, file: null }, 100, { table: { self: 50, ownPids: () => [], facts: () => undefined, stdout: () => undefined, kill: () => { throw new Error("no"); } } })).toEqual({ stopped: false, reason: "The command has already ended." });
    });
  });

  it("it has stopped, whatever Claude Code says of it, and also when it says nothing", async () => {
    const session = { online: true, status: "shell", pid: process.pid, startedAt: Date.now() - 60_000 };
    const state = (tracker = new ShellTracker(s.transcript)) => { tracker.update(); return tracker.shells(session).map((x) => [x.state, x.exitCode]); };
    const begin = async () => {
      const run = await s.run("sleep 74");
      s.started(id, "sleep 74");
      s.answered(id, "", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: run.taskId });
      return run;
    };
    const failed = (taskId: string) => s.note(`<task-id>${taskId}</task-id>\n<status>failed</status>\n<summary>"x" failed with exit code 144</summary>`);
    await cases({
      "it says nothing": async () => {
        const run = await begin();
        const tracker = new ShellTracker(s.transcript);
        expect(state(tracker)).toEqual([["running", undefined]]);
        await stopReal(id, run);
        expect(state(tracker)).toEqual([["stopped", undefined]]);
      },
      "it says failed, before all is gone": async () => {
        const run = await begin();
        const stopping = stopReal(id, run);
        failed(run.taskId);
        expect(state()).toEqual([["running", undefined]]);
        await stopping;
        expect(state()).toEqual([["stopped", undefined]]);
      },
      "a normal command: its result is what it had printed, whenever that is told": async () => {
        const tracker = new ShellTracker(s.transcript);
        for (const [n, told] of ["before", "after"].entries()) {
          const call = `${id}-${told}`;
          const run = await s.run(`sleep 7${n}4`);
          s.started(call, `sleep 7${n}4`);
          state(tracker);
          const tell = () => s.answered(call, "Exit code 144\nso far", "Error: Exit code 144\nso far", { error: true });
          const stopping = stopReal(call, run);
          if (told === "before") tell();
          await stopping;
          expect(state(tracker).at(-1)).toEqual(["stopped", undefined]);
          if (told === "after") tell();
          for (const t of [tracker, new ShellTracker(s.transcript)]) {
            t.update();
            expect(t.shell(call, session)).toMatchObject({ info: { state: "stopped" }, result: "so far" });
            expect(t.shell(call, session)!.info.exitCode).toBeUndefined();
          }
        }
      },
      "a normal command without a call-started record, seen by a page that opens later": async () => {
        const run = await s.run("sleep 74");
        s.called(id, "sleep 74");
        await stopReal(id, run);
        s.answered(id, "Exit code 144", "Error: Exit code 144", { error: true });
        expect(state()).toEqual([["stopped", undefined]]);
      },
      "not stopped by the user": async () => { failed((await begin()).taskId); expect(state()).toEqual([["failed", 144]]); },
    });
  });

  describe("until all is gone it runs, whatever Claude Code says of it", () => {
    const DEAF = `(trap "" TERM; echo up; exec sleep 75)`;
    const session = { online: true, status: "idle", pid: process.pid, startedAt: Date.now() - 60_000 };
    /** What every page sees: a tracker of its own. */
    const seen = (over = {}) => {
      const tracker = new ShellTracker(s.transcript);
      tracker.update();
      const { state, stopping, left } = tracker.shell(id, { ...session, ...over })!.info;
      return [state, stopping, left, tracker.shells({ ...session, ...over }).length];
    };
    const begin = async () => {
      const run = await s.run(DEAF);
      s.started(id, DEAF);
      s.answered(id, "", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: run.taskId });
      await soon(() => text(run.file) === "up\n");
      return run;
    };
    const says = (taskId: string, status: string) => s.note(`<task-id>${taskId}</task-id>\n<status>${status}</status>\n<summary>"x" failed with exit code 144</summary>`);
    const note = () => join(useCodeCliDir(), "shell-stops", id);
    /** Its shell ends, but a child gets no signal: as if it could not be killed. */
    const unkillable = async (shellToo = false) => {
      const run = await begin();
      const unable = { ...table, kill: (pid: number, signal: NodeJS.Signals) => { if (pid === run.proc.pid && !shellToo) process.kill(pid, signal); } };
      const child = childPids(run.proc.pid)[0]!;
      const others = () => newPids().filter((pid) => processFacts(pid)?.sid === run.proc.pid);
      const stopping = stopShell(id, shellOf(run), process.pid, { termMs: 100, killMs: 100, table: unable });
      if (!shellToo) await soon(() => processFacts(run.proc.pid) === undefined);
      clock.skip(200);
      const answer = await stopping;
      return { run, child, others, answer };
    };
    const kill = async (child: number, others: () => number[]) => { process.kill(child, "SIGKILL"); await soon(() => others().length === 0); };

    it("a script that ignores the signal, whose shell ends at once", async () => {
      for (const status of ["failed", "killed"]) {
        const run = await begin();
        const stopping = stopReal(id, run, { termMs: 600, killMs: 1_500 });
        await soon(() => processFacts(run.proc.pid) === undefined);
        says(run.taskId, status);
        expect(seen()).toEqual(["running", true, undefined, 1]);
        expect(seen({ online: false })[0]).toBe("running");
        // A second request finds no shell any more, but waits for the same end.
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        const second = stopCommand(tracker, session, id, () => {});
        clock.skip(600);
        expect((await second).stopped).toBe(true);
        expect(await stopping).toEqual({ stopped: true });
        expect(seen()).toEqual(["stopped", undefined, undefined, 1]);
        s.end();
        next();
      }
    });

    it("processes that are left: never stopped, and their number can still be read; stopped once they end", async () => {
      const { run, child, others, answer } = await unkillable();
      says(run.taskId, "failed");
      const count = others().length;
      expect(answer).toEqual({ stopped: false, reason: expect.stringMatching(/^\d of its processes still runs?\.$/) });
      expect(seen().slice(0, 2)).toEqual(["running", undefined]);
      expect(seen()[2]).toBeGreaterThan(0);
      expect(count).toBeGreaterThan(0);
      const tracker = new ShellTracker(s.transcript);
      tracker.update();
      expect(await stopCommand(tracker, session, id, () => {})).toMatchObject({ stopped: false, reason: expect.stringMatching(/still runs?\.$/) });
      // Old notes go with the next Stop, but not this one.
      utimesSync(note(), new Date(0), new Date(0));
      const other = await s.run("sleep 74");
      await stopReal(`${id}-other`, other);
      expect(seen()[0]).toBe("running");
      await kill(child, others);
      expect(seen()).toEqual(["stopped", undefined, undefined, 1]);
    });

    it("old notes whose processes are gone: one look writes one note and clears the others, once", () => {
      const dir = join(useCodeCliDir(), "shell-stops");
      mkdirSync(dir, { recursive: true });
      for (const name of ["a", "b", "c"]) {
        writeFileSync(join(dir, name), JSON.stringify({ left: [[process.pid, "another start"]], survived: false }));
        utimesSync(join(dir, name), new Date(0), new Date(0));
      }
      // Every write reads the clock for the note's time: a loop reads it again and again.
      const now = Date.now;
      let reads = 0;
      Date.now = () => (reads++, now());
      try {
        expect(stopState("a")?.at).toBeGreaterThan(0);
      } finally {
        Date.now = now;
      }
      expect(reads).toBeLessThan(5);
      expect(readdirSync(dir)).toEqual(["a"]);
    });

    it("a Stop that was itself ended half way: Claude Code's word counts again", async () => {
      const { run, child, others } = await unkillable();
      says(run.taskId, "failed");
      await Bun.write(note(), "{}");
      const age = (ms: number) => utimesSync(note(), new Date(Date.now() - ms), new Date(Date.now() - ms));
      // As long as a Stop can take, and a little more.
      age(8_000);
      expect(seen()).toEqual(["running", true, undefined, 1]);
      age(11_000);
      expect(seen()).toEqual(["failed", undefined, undefined, 1]);
      await kill(child, others);
    });

    it("a Stop that failed: how the command ends later is its own doing, and is news then", async () => {
      const { run, child, others } = await unkillable(true);
      const page = new ShellTracker(s.transcript);
      const shown = () => { page.update(); return page.shells(session).map((x) => [x.state, x.exitCode, (x.left ?? 0) > 0]); };
      expect(shown()).toEqual([["running", undefined, true]]);
      process.kill(run.proc.pid, "SIGKILL");
      // Claude Code said it long before the last process ended.
      s.note(`<task-id>${run.taskId}</task-id>\n<status>failed</status>\n<summary>"x" failed with exit code 3</summary>`, Date.now() - 60_000);
      expect(shown()).toEqual([["running", undefined, true]]);
      await kill(child, others);
      expect(shown()).toEqual([["failed", 3, false]]);
      expect(seen()[0]).toBe("failed");
    });
  });
});
