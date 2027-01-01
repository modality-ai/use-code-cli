import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inTurn } from "../../../lib/__tests__/named-cases";
import { quickSleep } from "../../../lib/__tests__/quick-time";
import { OLD_SID, SID, shellSession } from "../../../lib/__tests__/shell-session";
import { fetchMonitorProjections } from "../../../lib/schedule-projections";
import { childPids, processFacts } from "../../../lib/process-info";
import { useCodeCliDir } from "../../../lib/state-paths";
import { monitorsCommand } from "../monitors";
import { sessionCommand, type SessionArgs } from "../session";

/** Everything runs in shellSession's temp HOME; "alpha" is this test's own process. */
let s: ReturnType<typeof shellSession>;
let log: ReturnType<typeof spyOn>;
let realSleep: () => void;
beforeEach(() => { realSleep = quickSleep(); id = SID; s = shellSession(); s.registry(); log = spyOn(console, "log").mockImplementation(() => {}); });
afterEach(() => { log.mockRestore(); s.end(); realSleep(); });
/** Each case in a session of its own. */
const cases = (all: Record<string, () => unknown>) => inTurn(all, () => { s.end(); s = shellSession(); s.registry(); });

const WATCH = "sleep 202";
const OTHER = "sleep 203";
const TOO_MUCH = "[Monitor stopped — too much output (1 events suppressed over 30s). Restart with a more selective source.]";
const AGO = 15 * 60_000;
/** Called and answered as Claude Code writes it, 16 minutes ago; its session is older. */
const watch = (id: string, { command = WATCH, at = Date.now() - AGO - 60_000 } = {}) => {
  s.registry({ startedAt: at - 60_000 });
  s.called(id, command, { name: "Monitor", at, input: { description: `watch ${id}`, timeout_ms: 5000 } });
  s.answered(id, `Monitor started (task ${id}task, timeout 5000ms).`, { taskId: `${id}task`, timeoutMs: 5000 }, { at });
};
const event = (id: string, line: string, at = Date.now() - AGO) => s.note(`<task-id>${id}task</task-id>\n<summary>Monitor event: "x"</summary>\n<event>${line}</event>`, at);
const shell = (command = WATCH) => s.run(command, { sink: "pipe" });
/** With its command, that would outlive it. */
const end = async ({ proc }: { proc: Bun.Subprocess }) => {
  for (const pid of [...childPids(proc.pid), proc.pid]) process.kill(pid, 9);
  await proc.exited;
};

/** The session's id now: a /clear gives it another. */
let id = SID;
const terminal = async () => ((await monitorsCommand.execute({ target: id } as never)) as any).data.map((m: any) => m.id);
const session = async (flags: Partial<SessionArgs> = {}) => (await sessionCommand.execute({ target: id, ...flags } as SessionArgs)) as any;
/** The ids in all three lists, that must agree. The page's has its own order, by minute and title. */
const lists = async () => {
  const ids = await terminal();
  const detail = await session();
  expect(detail.data.monitors.map((m: any) => m.id)).toEqual(ids);
  const page = await fetchMonitorProjections({ execute: ({ command }) => (command === "sessions" ? { data: [{ sessionId: id }] } : detail) });
  expect(page.monitors.map((m) => m.id.split(":").at(-1)).sort()).toEqual([...ids].sort());
  return ids;
};

describe("the lists of running Monitors", () => {
  /** How each one ends, by its id: all in one session, so a wrong one is named in the diff. */
  const ends: Record<string, (id: string) => unknown> = {
    tooMuchOutput: (id) => event(id, TOO_MUCH),
    expired: (id) => event(id, "[Monitor expired after 5s with 5 events delivered. Re-arm it.]"),
    timedOut: (id) => event(id, "Monitor timed out with no events delivered."),
    taskNotification: (id) => s.note(`<task-id>${id}task</task-id>\n<status>completed</status>\n<summary>Monitor "x" stream ended</summary>`, Date.now() - AGO),
    taskStop: (id) => {
      const message = `Successfully stopped task: ${id}task (x)`;
      s.called("t1", "", { name: "TaskStop", input: { task_id: `${id}task` } });
      s.answered("t1", JSON.stringify({ message }), { message, task_id: `${id}task` });
    },
    taskStopToldOnlyAsText: (id) => {
      s.called("t2", "", { name: "TaskStop" });
      s.answered("t2", JSON.stringify({ message: `Successfully stopped task: ${id}task (x)` }), undefined);
    },
    taskStopFindsItGone: (id) => {
      s.called("t3", "", { name: "TaskStop" });
      s.answered("t3", `<tool_use_error>No task found with ID: ${id}task</tool_use_error>`, `Error: No task found with ID: ${id}task`, { error: true });
    },
  };
  it("one that ended leaves them, however it ended", async () => {
    const ids = Object.keys(ends);
    for (const id of [...ids, "other"]) watch(id, { command: `./${id}` });
    expect(await lists()).toEqual([...ids, "other"].map((id) => `${id}task`));
    for (const id of ids) ends[id]!(id);
    expect(await lists()).toEqual(["othertask"]);
  });

  it("one that ended leaves them: the user's own Stop, before Claude Code says anything", async () => {
    watch("m");
    const run = await shell();
    expect(await lists()).toEqual(["mtask"]);
    expect(await session({ "shell-stop": "mtask" })).toMatchObject({ success: true });
    await run.proc.exited;
    expect(await lists()).toEqual([]);
  });

  it("one from before a /clear is in them while it is proven to run", async () => {
    watch("m");
    watch("unproven", { command: "./other" });
    watch("over");
    s.note("<task-id>overtask</task-id><status>completed</status>");
    const run = await shell();
    id = OLD_SID;
    writeFileSync(s.transcript.replace(SID, id), JSON.stringify({ type: "derived-from", sessions: [{ id: SID, via: "clear" }] }) + "\n");
    s.registry({ sessionId: id, startedAt: Date.now() - 2 * AGO });
    expect(await lists()).toEqual(["mtask"]);
    const [row] = ((await monitorsCommand.execute({ target: id } as never)) as any).data;
    expect(row).toMatchObject({ description: "watch m", timeoutMs: 5000, line: null });
    await end(run);
    expect(await lists()).toEqual([]);
  });

  it("one that runs stays, whatever was printed", () =>
    cases({
      "the words of an end from the command itself, and what our own Stop could not end": async () => {
        watch("m");
        watch("unstopped", { command: OTHER });
        const [run, left] = [await shell(), await shell(OTHER)];
        event("m", TOO_MUCH);
        const dir = join(useCodeCliDir(), "shell-stops");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "unstopped"), JSON.stringify({ left: [[left.proc.pid, processFacts(left.proc.pid)!.start]] }));
        s.note("<task-id>unstoppedtask</task-id>\n<status>failed</status>", Date.now() - AGO);
        expect(await lists()).toEqual(["mtask", "unstoppedtask"]);
        await end(run);
        await end(left);
        expect(await lists()).toEqual([]);
      },
      "a status in an event, and the words of a TaskStop in another command's output": async () => {
        watch("event", { command: "./event" });
        watch("m");
        event("event", "<status>completed</status>");
        for (const [id, text] of [["a", "Successfully stopped task: mtask (x)"], ["b", "No task found with ID: mtask"]] as const) {
          s.called(id, "cat notes");
          s.answered(id, text, { stdout: text, stderr: "", interrupted: false });
        }
        expect(await lists()).toEqual(["eventtask", "mtask"]);
      },
      "the same command lost with an earlier process of the session; and two of one command, both said to be over, one process gone: nobody knows which": async () => {
        watch("lost", { at: Date.now() - 2 * AGO });
        watch("m");
        watch("a", { command: OTHER });
        watch("b", { command: OTHER });
        const [run, either] = [await shell(), await shell(OTHER)];
        for (const id of ["m", "a", "b"]) event(id, TOO_MUCH);
        expect(await lists()).toEqual(expect.arrayContaining(["mtask", "atask", "btask"]));
        await end(run);
        await end(either);
        const left = await lists();
        for (const id of ["mtask", "atask", "btask"]) expect(left).not.toContain(id);
      },
    }));
});
