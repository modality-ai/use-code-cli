import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { childPids } from "../process-info";
import { ShellTracker, SHELL_ENDED_MS, type ShellSession } from "../shell-tracker";
import { inTurn } from "./named-cases";
import { OLD_SID, SID, shellSession } from "./shell-session";

let s: ReturnType<typeof shellSession>;
beforeEach(() => { s = shellSession(); });
afterEach(() => s.end());

const live = (over: Partial<ShellSession> = {}): ShellSession => ({ online: true, status: "busy", pid: process.pid, startedAt: Date.now() - 60_000, ...over });
const list = (over: Partial<ShellSession> = {}, tracker = new ShellTracker(s.transcript)) => {
  tracker.update();
  return tracker.shells(live(over));
};
const brief = (over: Partial<ShellSession> = {}) => list(over).map((x) => [x.id, x.state, x.exitCode, x.background]);
/** Each case in a session of its own. */
const cases = (all: Record<string, () => unknown>) => inTurn(all, () => { s.end(); s = shellSession(); });
const SLEEP = "sleep 20";
const OK = { stdout: "out", stderr: "", interrupted: false };

describe("which shells run", () => {
  it("a call runs from its call-started record; the tool_use record, and what waits for an approval, do not count", () =>
    cases({
      "waits for its approval": () => { s.called("a", SLEEP); expect(brief()).toEqual([]); },
      "approved later: the time is that of the start": () => {
        const at = Date.now() - 3_000;
        s.called("a", SLEEP, { at: at - 40_000 });
        s.started("a", SLEEP, { at });
        expect(list()).toEqual([{ id: "a", command: SLEEP, background: false, startedAt: at, state: "running", readable: false }]);
      },
      "the tool_use record comes after the start": () => {
        const at = Date.now() - 3_000;
        s.started("a", SLEEP, { at });
        s.called("a", SLEEP, { at: at - 9 });
        expect(list().map((x) => [x.startedAt, x.description])).toEqual([[at, "about a"]]);
      },
      "two at once, in start order": () => {
        s.started("b", "two", { at: Date.now() - 10 });
        s.started("a", "one", { at: Date.now() - 20 });
        expect(brief().map(([id]) => id)).toEqual(["a", "b"]);
      },
      "other tools, a subagent's calls and the copies sent to the model are no shells": () => {
        s.started("e", "x", { name: "Edit" });
        s.called("c", SLEEP, { isSidechain: true });
        s.answered("c", "", { ...OK, backgroundTaskId: "bg1" });
        s.add({ type: "api-request-blob", message: { content: [{ type: "tool_use", id: "z", name: "Bash", input: { command: SLEEP } }] } });
        expect(brief()).toEqual([]);
      },
    }));

  it("a command that needed no approval has no call-started: its process proves that it runs", async () => {
    s.called("a", SLEEP, { at: Date.now() - 50 });
    const tracker = new ShellTracker(s.transcript);
    expect(list({}, tracker)).toEqual([]);
    const { proc } = await s.run(SLEEP);
    for (let look = 0; look < 2; look++) expect(list({}, tracker).map((x) => [x.id, x.state, x.readable])).toEqual([["a", "running", true]]);
    proc.kill(9);
    await proc.exited;
    s.answered("a", "out", OK);
    expect(list({}, tracker).map((x) => x.state)).toEqual(["finished"]);
  });

  it("a call that ended is a shell only if something shows that it ran", () => {
    const refuse = () => s.answered("a", "The user doesn't want to proceed with this tool use.", "User rejected tool use", { error: true });
    /** In the list, and asked for by its id. */
    const both = (tracker = new ShellTracker(s.transcript)) => [list({}, tracker).map((x) => x.state), tracker.shell("a", live())?.info.state];
    return cases({
      "refused at its prompt": () => { s.called("a", SLEEP); refuse(); expect(both()).toEqual([[], undefined]); },
      "refused, to run in the background": () => { s.called("a", SLEEP, { input: { run_in_background: true } }); refuse(); expect(both()).toEqual([[], undefined]); },
      "approved, then interrupted": () => { s.called("a", SLEEP); s.started("a", SLEEP); refuse(); expect(both()).toEqual([["stopped"], "stopped"]); },
      "no approval needed, over before its process was seen": () => { s.called("a", SLEEP); s.answered("a", "out", OK); expect(both()).toEqual([[], undefined]); },
      "no approval needed, its process seen, then interrupted": async () => {
        s.called("a", SLEEP);
        await s.run(SLEEP);
        const tracker = new ShellTracker(s.transcript);
        expect(both(tracker)).toEqual([["running"], "running"]);
        refuse();
        expect(both(tracker)).toEqual([["stopped"], "stopped"]);
      },
      "no approval needed, in the background": () => {
        s.called("a", SLEEP, { input: { run_in_background: true } });
        s.answered("a", "", { ...OK, backgroundTaskId: "bg1" });
        s.note("<task-id>bg1</task-id>\n<status>killed</status>");
        expect(both()).toEqual([["stopped"], "stopped"]);
      },
      "still waiting when its session ended": () => {
        s.called("a", SLEEP);
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        expect(tracker.shell("a", live({ online: false }))).toBeNull();
      },
    });
  });

  it("how a normal command ends", () => {
    const refused = "The user doesn't want to proceed with this tool use. The tool use was rejected";
    const ends: Record<string, [Parameters<typeof s.answered>, unknown[]]> = {
      "well": [["a", "out", OK], ["finished", 0, "out"]],
      "with a code that is no failure (grep)": [["a", "", { ...OK, stdout: "", returnCodeInterpretation: "No matches found" }], ["finished", undefined, ""]],
      "with a failure": [["a", "Exit code 2\nbad", "Error: Exit code 2\nbad", { error: true }], ["failed", 2, "bad"]],
      "with another error": [["a", "no shell", "Error: no shell", { error: true }], ["failed", undefined, "no shell"]],
      "by Interrupt": [["a", refused, "User rejected tool use", { error: true }], ["stopped", undefined, undefined]],
      "by Interrupt, told in the result": [["a", "x", { ...OK, interrupted: true }], ["stopped", undefined, undefined]],
    };
    return cases(Object.fromEntries(Object.entries(ends).map(([name, [answer, want]]) => [name, () => {
      s.started("a", SLEEP);
      s.answered(...answer);
      const tracker = new ShellTracker(s.transcript);
      tracker.update();
      const got = tracker.shell("a", live())!;
      expect([got.info.state, got.info.exitCode, got.result]).toEqual(want as never);
      expect(got.info.endedAt).toBeGreaterThan(0);
    }])));
  });

  it("a background command goes on after its result, and ends with its notification", () => {
    const moved = (id: string) => s.answered(id, "Command was moved to the background", { ...OK, backgroundTaskId: "bg1" });
    const begin = () => { s.started("a", SLEEP); moved("a"); };
    const note = (status: string, summary: string) => s.note(`<task-id>bg1</task-id>\n<status>${status}</status>\n<summary>${summary}</summary>`);
    return cases({
      "moved there while it ran (Ctrl+B, a timeout)": () => {
        s.started("a", SLEEP);
        expect(brief()).toEqual([["a", "running", undefined, false]]);
        moved("a");
        expect(brief()).toEqual([["a", "running", undefined, true]]);
      },
      "started there without an approval": () => { s.called("a", SLEEP, { input: { run_in_background: true } }); moved("a"); expect(brief()).toEqual([["a", "running", undefined, true]]); },
      "asked for there, not yet approved": () => { s.called("a", SLEEP, { input: { run_in_background: true } }); expect(brief()).toEqual([]); },
      "completed": () => { begin(); note("completed", 'Background command "x" completed (exit code 0)'); expect(brief()).toEqual([["a", "finished", 0, true]]); },
      "failed": () => { begin(); note("failed", 'Background command "x" failed with exit code 3'); expect(brief()).toEqual([["a", "failed", 3, true]]); },
      "killed": () => { begin(); note("killed", 'Task "x" was stopped by the user'); expect(brief()).toEqual([["a", "stopped", undefined, true]]); },
      "told as a message to the session": () => {
        begin();
        s.add({ type: "user", timestamp: new Date().toISOString(), origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>\n<task-id>bg1</task-id>\n<status>completed</status>\n</task-notification>" } });
        expect(brief()).toEqual([["a", "finished", undefined, true]]);
      },
      "stopped with TaskStop": () => { begin(); s.answered("t", "{}", { message: "Successfully stopped task: bg1 (x)", task_id: "bg1" }); expect(brief()).toEqual([["a", "stopped", undefined, true]]); },
      "someone else's task, or a person who writes the same words": () => {
        begin();
        s.note("<task-id>other</task-id>\n<status>completed</status>");
        s.add({ type: "user", timestamp: new Date().toISOString(), origin: { kind: "human" }, message: { role: "user", content: "<task-notification><task-id>bg1</task-id><status>completed</status></task-notification>" } });
        expect(brief()).toEqual([["a", "running", undefined, true]]);
      },
    });
  });

  it("a Monitor is a background shell: its events do not end it, its last one or its expiry does", () => {
    const begin = () => { s.started("m", "./watch", { name: "Monitor" }); s.answered("m", "Monitor started (task mon1)", { taskId: "mon1", timeoutMs: 5000 }); };
    return cases({
      "an event, whatever the command printed": () => {
        begin();
        s.note("<task-id>mon1</task-id>\n<summary>Monitor event</summary>\n<event><status>completed</status></event>");
        expect(brief()).toEqual([["m", "running", undefined, true]]);
      },
      "its stream ended": () => { begin(); s.note('<task-id>mon1</task-id>\n<status>completed</status>\n<summary>Monitor "x" stream ended</summary>'); expect(brief()).toEqual([["m", "finished", undefined, true]]); },
      "expired": () => { begin(); s.note("<task-id>mon1</task-id>\n<summary>Monitor event</summary>\n<event>[Monitor expired after 5s with 5 events delivered. Re-arm it.]</event>"); expect(brief()).toEqual([["m", "stopped", undefined, true]]); },
    });
  });

  it("a Monitor that Claude Code ended has stopped once its process is gone; the same words from the command itself end nothing", () => {
    const WATCH = "sleep 201";
    const TOO_MUCH = "[Monitor stopped — too much output (1 events suppressed over 30s). Restart with a more selective source.]";
    const watch = (id: string, command = WATCH) => { s.started(id, command, { name: "Monitor" }); s.answered(id, "", { taskId: `m${id}`, timeoutMs: 5000 }); };
    const event = (id: string, line: string) => s.note(`<task-id>m${id}</task-id>\n<summary>Monitor event: "x"</summary>\n<event>${line}</event>`);
    const states = (over = {}) => brief(over).map(([id, state]) => [id, state]);
    const end = async (run: { proc: Bun.Subprocess }) => { run.proc.kill(9); await run.proc.exited; };
    return cases({
      "for each of its words, also after another line": async () => {
        for (const line of [TOO_MUCH, `tick\n${TOO_MUCH}`, "[Monitor expired after 5s with 5 events delivered.]", "Monitor timed out with no events delivered."]) {
          const id = `w${line.length}`;
          watch(id);
          event(id, line);
          expect(states().find(([x]) => x === id)).toEqual([id, "stopped"]);
        }
      },
      "while its process lives": async () => {
        watch("a");
        const run = await s.run(WATCH, { sink: "pipe" });
        event("a", TOO_MUCH);
        expect(states()).toEqual([["a", "running"]]);
        await end(run);
        expect(states()).toEqual([["a", "stopped"]]);
      },
      "two of the same command: only the one it was said of, and only when one process is gone": async () => {
        watch("a");
        watch("b");
        const [one] = [await s.run(WATCH, { sink: "pipe" }), await s.run(WATCH, { sink: "pipe" })];
        event("b", TOO_MUCH);
        expect(states()).toEqual([["a", "running"], ["b", "running"]]);
        await end(one);
        expect(states()).toEqual([["a", "running"], ["b", "stopped"]]);
      },
      "other words that only name it": () => { watch("a"); event("a", "the Monitor stopped"); expect(states()).toEqual([["a", "running"]]); },
    });
  });

  it("no shell is left running by a session that ended, was resumed, or is idle", () => {
    const begin = () => {
      s.started("n", "normal", { at: Date.now() - 5_000 });
      s.started("b", "back", { at: Date.now() - 4_000 });
      s.answered("b", "", { ...OK, backgroundTaskId: "bg1" });
    };
    const ids = (over: Partial<ShellSession>) => { begin(); return brief(over).map(([id]) => id); };
    return cases({
      "busy": () => expect(ids({})).toEqual(["n", "b"]),
      "waiting": () => expect(ids({ status: "waiting" })).toEqual(["n", "b"]),
      "idle with background shells": () => expect(ids({ status: "shell" })).toEqual(["b"]),
      "idle": () => expect(ids({ status: "idle" })).toEqual([]),
      "frozen: reads as idle, but its shells are there": () => expect(ids({ status: "idle", stopped: true })).toEqual(["n", "b"]),
      "offline": () => expect(ids({ online: false })).toEqual([]),
      "resumed since: another process": () => expect(ids({ startedAt: Date.now() - 1_000 })).toEqual([]),
      "asked for by its id, a lost one has stopped": () => {
        begin();
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        expect(tracker.shell("n", live({ online: false }))!.info).toMatchObject({ state: "stopped", readable: false });
        expect(tracker.shell("nobody", live())).toBeNull();
      },
    });
  });

  describe("a background command goes on over a /clear", () => {
    const COMMAND = "sleep 205";
    const next = () => join(dirname(s.transcript), `${OLD_SID}.jsonl`);
    const write = (...records: object[]) => appendFileSync(next(), records.map((r) => JSON.stringify(r) + "\n").join(""));
    /** The first lines of the transcript that a /clear starts. */
    const clear = (via = "clear") => write({ type: "mode" }, { type: "derived-from", v: 1, sessionId: OLD_SID, sessions: [{ type: "claude_code_session", id: SID, via }] });
    const told = (body: string) => write({ type: "queue-operation", operation: "enqueue", timestamp: new Date().toISOString(), content: `<task-notification>\n${body}\n</task-notification>` });
    const start = async (id: string, monitor = false) => {
      const run = await s.run(COMMAND, monitor ? { sink: "pipe" } : {});
      s.started(id, COMMAND, { name: monitor ? "Monitor" : "Bash" });
      s.answered(id, "", monitor ? { taskId: run.taskId, timeoutMs: 5000 } : { ...OK, backgroundTaskId: run.taskId });
      return run;
    };
    const kill = async ({ proc }: { proc: Bun.Subprocess }) => { for (const pid of [...childPids(proc.pid), proc.pid]) process.kill(pid, 9); await proc.exited; };
    const look = (tracker = new ShellTracker(next()), over: Partial<ShellSession> = {}) => {
      const session = live({ status: "shell", ...over });
      tracker.update(session);
      return tracker.shells(session).map((x) => [x.id, x.state, x.exitCode, x.background]);
    };
    const RUNS = [["a", "running", undefined, true]];
    afterEach(() => rmSync(next(), { force: true }));

    it("runs until its end is told in the new transcript; its output and its Stop are found", async () => {
      for (const monitor of [false, true]) {
        const run = await start("a", monitor);
        clear();
        const tracker = new ShellTracker(next());
        expect(look(tracker)).toEqual(RUNS);
        const session = live({ status: "shell" });
        expect(tracker.shellOf("a", session)).toEqual({ pid: run.proc.pid, file: monitor ? null : run.file });
        if (!monitor) expect(tracker.shell("a", session)).toMatchObject({ info: { state: "running", readable: true }, file: run.file });
        await kill(run);
        expect(look(tracker)).toEqual(RUNS);
        told(`<task-id>${run.taskId}</task-id>\n<status>failed</status>\n<summary>x failed with exit code 3</summary>`);
        // Also for one that looks only now.
        for (const t of [tracker, new ShellTracker(next())]) expect(look(t)).toEqual([["a", "failed", 3, true]]);
        rmSync(next());
        s.end();
        s = shellSession();
      }
    });

    it("its end is told nowhere: its process decides, and its file knows the exit code", async () => {
      for (const [note, state, code] of [["", "stopped", undefined], ["\n[exited with code 0]\n", "finished", 0], ["\n[exited with code 7]\n", "failed", 7]] as const) {
        const run = await start("a");
        clear();
        const tracker = new ShellTracker(next());
        expect(look(tracker)).toEqual(RUNS);
        await kill(run);
        appendFileSync(run.file, note);
        expect(look(tracker)).toEqual(RUNS);
        const real = Date.now;
        try {
          Date.now = () => real() + 3_100;
          expect(look(tracker)).toEqual([["a", state, code, true]]);
        } finally {
          Date.now = real;
        }
        rmSync(next());
        s.end();
        s = shellSession();
      }
    });

    it("without its process nobody knows: never running, never stopped", async () => {
      s.started("a", COMMAND);
      s.answered("a", "", { ...OK, backgroundTaskId: "bg1" });
      clear();
      const tracker = new ShellTracker(next());
      expect(look(tracker)).toEqual([["a", "unknown", undefined, true]]);
      const session = live({ status: "shell" });
      expect([tracker.shell("a", session)!.info.state, tracker.shellOf("a", session)]).toEqual(["unknown", null]);
      expect(look(tracker, { online: false })).toEqual([]);
    });

    it("over two of them, and not what is no part of it", async () => {
      const run = await start("a");
      s.started("n", "normal");
      s.started("over", COMMAND);
      s.answered("over", "", { ...OK, backgroundTaskId: "bover" });
      s.note("<task-id>bover</task-id><status>completed</status>", Date.now() - SHELL_ENDED_MS - 1);
      const third = join(dirname(next()), "33333333-3333-4333-8333-333333333333.jsonl");
      clear();
      writeFileSync(third, JSON.stringify({ type: "derived-from", sessions: [{ id: OLD_SID, via: "clear" }] }) + "\n");
      expect(look(new ShellTracker(third))).toEqual(RUNS);
      // Another process ran the old session, or it was no /clear.
      expect(look(new ShellTracker(third), { startedAt: Date.now() + 1_000 })).toEqual([]);
      rmSync(next());
      clear("fork");
      expect(look()).toEqual([]);
      await kill(run);
    });
  });

  it("an ended shell stays in the list for a moment", () => {
    s.started("new", "x");
    s.answered("new", "out", OK, { at: Date.now() - SHELL_ENDED_MS + 2_000 });
    s.started("old", "x");
    s.answered("old", "out", OK, { at: Date.now() - SHELL_ENDED_MS - 1 });
    expect(brief().map(([id]) => id)).toEqual(["new"]);
  });

  it("reads on from where it was: half a line waits, and a rewritten transcript is read again", () => {
    const tracker = new ShellTracker(s.transcript);
    s.started("a", "one é");
    expect(list({}, tracker)).toHaveLength(1);
    const line = Buffer.from(JSON.stringify({ type: "call-started", timestamp: new Date().toISOString(), toolUseId: "b", name: "Bash", input: { command: "two é" } }) + "\n");
    const half = line.indexOf(0xc3) + 1; // in the middle of the é
    appendFileSync(s.transcript, line.subarray(0, half));
    expect(list({}, tracker)).toHaveLength(1);
    appendFileSync(s.transcript, line.subarray(half));
    expect(list({}, tracker).map((x) => x.command)).toEqual(["one é", "two é"]);
    writeFileSync(s.transcript, "{broken \"call-started\"\n");
    expect(list({}, tracker)).toEqual([]);
  });
});

describe("whose output a file is", () => {
  const file = (id: string, over: Partial<ShellSession> = {}, tracker = new ShellTracker(s.transcript)) => {
    tracker.update();
    tracker.shells(live(over));
    return tracker.shell(id, live(over))?.file ?? null;
  };

  it("a normal command: only the process that runs exactly it, when no other call or process could be meant", () =>
    cases({
      "quotes, lines and all": async () => {
        const command = `sleep 20 # it's "é" $HOME\necho 'two'`;
        s.started("a", command);
        const run = await s.run(command);
        expect(file("a")).toBe(run.file);
      },
      "another command, or one that only begins the same": async () => { s.started("a", "sleep 2"); await s.run("sleep 20"); expect(file("a")).toBeNull(); },
      "two calls with the same command": async () => { s.started("a", SLEEP); s.started("b", SLEEP); await s.run(SLEEP); expect([file("a"), file("b")]).toEqual([null, null]); },
      "two processes with the same command": async () => { s.started("a", SLEEP); await s.run(SLEEP); await s.run(SLEEP); expect(file("a")).toBeNull(); },
      "the same command once more, still waiting": async () => { s.started("a", SLEEP); s.called("b", SLEEP); const run = await s.run(SLEEP); expect([file("a"), file("b")]).toEqual([run.file, null]); },
      "one that a background shell has": async () => {
        const run = await s.run(SLEEP);
        s.started("b", SLEEP);
        s.answered("b", "", { ...OK, backgroundTaskId: run.taskId });
        s.started("a", SLEEP);
        expect([file("a"), file("b")]).toEqual([null, run.file]);
      },
      "a file made long before the call": async () => { s.started("a", SLEEP, { at: Date.now() + 10_000 }); await s.run(SLEEP); expect(file("a")).toBeNull(); },
      "a file made long after the call": async () => { s.started("a", SLEEP, { at: Date.now() - 10_000 }); await s.run(SLEEP); expect(file("a")).toBeNull(); },
      "output that goes to no file": async () => { s.started("a", SLEEP); await s.run(SLEEP, { sink: "pipe" }); expect(file("a")).toBeNull(); },
      "after /clear, in the folder of the session's first id": async () => { s.started("a", SLEEP); const run = await s.run(SLEEP, { sid: OLD_SID }); expect(file("a")).toBe(run.file); },
    }));

  it("the process of a background command: only when it is certain", () => {
    const pidOf = (id: string, over: Partial<ShellSession> = {}) => {
      const tracker = new ShellTracker(s.transcript);
      tracker.update();
      return tracker.shellOf(id, live(over))?.pid ?? null;
    };
    const back = (id: string, taskId: string) => { s.started(id, SLEEP); s.answered(id, "", { ...OK, backgroundTaskId: taskId }); };
    const watch = (id: string) => { s.started(id, SLEEP, { name: "Monitor" }); s.answered(id, "", { taskId: `m${id}` }); };
    return cases({
      "by its file, also with another one of the same command": async () => {
        const [a, b] = [await s.run(SLEEP), await s.run(SLEEP)];
        back("a", a.taskId);
        back("b", b.taskId);
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        expect(tracker.shellOf("a", live())).toEqual({ pid: a.proc.pid, file: a.file });
        expect([pidOf("a"), pidOf("b"), pidOf("nobody")]).toEqual([a.proc.pid, b.proc.pid, null]);
        expect([pidOf("a", { online: false }), pidOf("a", { pid: a.proc.pid })]).toEqual([null, null]);
      },
      "a process without a login session of its own is not its shell": async () => { const a = await s.run(SLEEP, { detached: false }); back("a", a.taskId); expect(pidOf("a")).toBeNull(); },
      "ended": async () => { const a = await s.run(SLEEP); back("a", a.taskId); a.proc.kill(9); await a.proc.exited; expect(pidOf("a")).toBeNull(); },
      "a Monitor, by its exact command": async () => {
        watch("a");
        // Claude Code writes its output there; the process itself does not.
        writeFileSync(s.taskPath("ma"), "");
        await s.run("sleep 200", { sink: "pipe" });
        await s.run(SLEEP);
        expect(pidOf("a")).toBeNull();
        const a = await s.run(SLEEP, { sink: "pipe" });
        expect(pidOf("a")).toBe(a.proc.pid);
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        expect(tracker.shellOf("a", live())).toEqual({ pid: a.proc.pid, file: null });
      },
      "two such Monitors, or two such processes": async () => {
        watch("a");
        await s.run(SLEEP, { sink: "pipe" });
        watch("b");
        expect(pidOf("a")).toBeNull();
        s.answered("t", "{}", { message: "Successfully stopped task: mb", task_id: "mb" });
        expect(pidOf("a")).not.toBeNull();
        await s.run(SLEEP, { sink: "pipe" });
        expect(pidOf("a")).toBeNull();
      },
    });
  });

  it("the process of a normal command: only when nothing else can be meant", () => {
    const proven = (over: Partial<ShellSession> = {}) => {
      const tracker = new ShellTracker(s.transcript);
      tracker.update();
      return tracker.shellOf("a", live(over));
    };
    /** What a subagent of this session wrote. */
    const subagent = (records: object[], { sid = SID, path = "agent-a1.jsonl", at }: { sid?: string; path?: string; at?: number } = {}) => {
      const file = join(dirname(s.transcript), sid, "subagents", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, records.map((r) => JSON.stringify(r) + "\n").join(""));
      // On macOS an earlier time changes when the file was made, too.
      if (at) utimesSync(file, at / 1000, at / 1000);
    };
    const use = (command = SLEEP) => ({ type: "assistant", isSidechain: true, message: { content: [{ type: "tool_use", id: "x", name: "Bash", input: { command } }] } });
    const result = (toolUseResult: unknown = OK) => ({ type: "user", isSidechain: true, message: { content: [{ type: "tool_result", tool_use_id: "x", content: "" }] }, toolUseResult });
    const begin = async (sid?: string) => { s.started("a", SLEEP); return s.run(SLEEP, { sid }); };
    /** Claude Code's copy of the user's shell, written so many ms ago. */
    const snapshot = (ago: number) => {
      const path = join(s.root, ".claude", "shell-snapshots", "snapshot-bash-abc123.sh");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "");
      if (ago) utimesSync(path, (Date.now() - ago) / 1000, (Date.now() - ago) / 1000);
      return path;
    };
    const first = async (called: number, written = 0) => { s.started("a", SLEEP, { at: Date.now() - called }); return s.run(SLEEP, { snapshot: snapshot(written) }); };
    return cases({
      "its own": async () => { const run = await begin(); expect(proven()).toEqual({ pid: run.proc.pid, file: run.file }); expect(proven({ status: "idle" })).toBeNull(); },
      "without a call-started record, as `sleep`": async () => { s.called("a", SLEEP); const run = await s.run(SLEEP); expect(proven()?.pid).toBe(run.proc.pid); },
      "that one, a second after the call": async () => { s.called("a", SLEEP, { at: Date.now() - 1_000 }); await s.run(SLEEP); expect(proven()).toBeNull(); },
      "started a second before its file": async () => { s.started("a", SLEEP, { at: Date.now() - 1_000 }); await s.run(SLEEP); expect([file("a") !== null, proven()]).toEqual([true, null]); },
      "the first of its process, that waited for the snapshot of the user's shell": async () => {
        const run = await first(700);
        expect([file("a"), proven()?.pid]).toEqual([run.file, run.proc.pid]);
      },
      "that one, on a slow computer": async () => { const run = await first(4_000); expect([file("a"), proven()?.pid]).toEqual([run.file, run.proc.pid]); },
      "made a while after the snapshot": async () => { await first(1_600, 800); expect(proven()).toBeNull(); },
      "a snapshot from before the call": async () => { await first(700, 900); expect(proven()).toBeNull(); },
      "a later one, just after the snapshot, with a subagent at that time": async () => {
        subagent([use("sleep 21")]);
        await Bun.sleep(2);
        await first(100, 300);
        expect(proven()).not.toBeNull();
      },
      "a snapshot that only the command names": async () => {
        const command = `source ${snapshot(0)} ; sleep 20`;
        s.started("a", command, { at: Date.now() - 700 });
        await s.run(command);
        expect(proven()).toBeNull();
      },
      "the first one, with a subagent at that time; one that came later could not have made its file": async () => {
        subagent([use("sleep 21")]);
        await Bun.sleep(2);
        await first(700);
        expect(proven()).toBeNull();
        rmSync(join(dirname(s.transcript), SID), { recursive: true });
        subagent([use("sleep 21")]);
        expect(proven()).not.toBeNull();
        subagent([use()]);
        expect(proven()).toBeNull();
      },
      "another command beside it": async () => { const run = await begin(); s.started("b", "sleep 21"); await s.run("sleep 21"); expect(proven()?.pid).toBe(run.proc.pid); },
      "a second process of it, also once its file is known": async () => {
        await begin();
        const tracker = new ShellTracker(s.transcript);
        tracker.update();
        expect(tracker.shellOf("a", live())).not.toBeNull();
        await s.run(SLEEP);
        expect(tracker.shellOf("a", live())).toBeNull();
      },
      "a background one of it is another one": async () => {
        const back = await s.run(SLEEP);
        s.started("b", SLEEP);
        s.answered("b", "", { ...OK, backgroundTaskId: back.taskId });
        const run = await begin();
        expect(proven()?.pid).toBe(run.proc.pid);
      },
      "another call of it, still waiting": async () => { await begin(); s.called("b", SLEEP); expect(proven()).toBeNull(); },
      "one of it that an earlier process left open": async () => { s.called("b", SLEEP, { at: Date.now() - 90_000 }); await begin(); expect(proven()).not.toBeNull(); },
      "without a login session of its own": async () => { s.started("a", SLEEP); await s.run(SLEEP, { detached: false }); expect(proven()).toBeNull(); },
      "output that goes to no file": async () => { s.started("a", SLEEP); await s.run(SLEEP, { sink: "pipe" }); expect(proven()).toBeNull(); },
      "moved to the background, by its task": async () => { const run = await begin(); s.answered("a", "", { ...OK, backgroundTaskId: run.taskId }); await s.run(SLEEP); expect(proven()?.pid).toBe(run.proc.pid); },
      "a subagent runs it": async () => { await begin(); subagent([use()]); expect(proven()).toBeNull(); },
      "a subagent of a subagent's folder runs it": async () => { await begin(); subagent([use()], { path: "workflows/w1/agent-a1.jsonl" }); expect(proven()).toBeNull(); },
      "a subagent moved it to the background": async () => { await begin(); subagent([use(), result({ ...OK, backgroundTaskId: "b9" })]); expect(proven()).toBeNull(); },
      "after /clear, a subagent from before it": async () => { await begin(OLD_SID); expect(proven()).not.toBeNull(); subagent([use()], { sid: OLD_SID }); expect(proven()).toBeNull(); },
      "a subagent that ran it, runs another one, or was of an earlier process": async () => {
        await begin();
        for (const [records, at] of [[[use(), result()]], [[use("sleep 21")]], [[use()], Date.now() - 90_000]] as [object[], number?][]) {
          subagent(records, { at });
          expect(proven()).not.toBeNull();
        }
      },
    });
  });

  it("a background command: its task's file in the session's folder, else the only one of the project", () => {
    const begin = (taskId = "bg1") => { s.started("a", SLEEP); s.answered("a", "", { ...OK, backgroundTaskId: taskId }); };
    const put = (sid?: string, id = "bg1") => { const path = s.taskPath(id, sid); writeFileSync(path, "x"); return path; };
    const third = "33333333-3333-4333-8333-333333333333";
    return cases({
      "its own": () => { begin(); put(OLD_SID); const own = put(); expect(file("a")).toBe(own); },
      "of before /clear": () => { begin(); const old = put(OLD_SID); expect(file("a")).toBe(old); },
      "two others: not certain": () => { begin(); put(OLD_SID); put(third); expect(file("a")).toBeNull(); },
      "none": () => { begin(); expect(file("a")).toBeNull(); },
      "gone since": () => { begin(); const own = put(); const t = new ShellTracker(s.transcript); expect(file("a", {}, t)).toBe(own); rmSync(own); expect(file("a", {}, t)).toBeNull(); },
      "a link (as Claude Code makes for subagents)": () => { begin(); symlinkSync(s.transcript, s.taskPath("bg1")); expect(file("a")).toBeNull(); },
      "a link to another task": () => { begin(); symlinkSync(put(undefined, "bg2"), s.taskPath("bg1")); expect(file("a")).toBeNull(); },
      "a task id that is a path": () => { begin("../../secret"); expect(file("a")).toBeNull(); },
    });
  });
});
