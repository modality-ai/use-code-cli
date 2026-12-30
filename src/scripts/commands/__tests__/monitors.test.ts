import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inTurn } from "../../../lib/__tests__/named-cases";
import { OLD_SID, SID, shellSession } from "../../../lib/__tests__/shell-session";
import { fetchMonitorProjections } from "../../../lib/schedule-projections";
import { childPids, processFacts } from "../../../lib/process-info";
import { useCodeCliDir } from "../../../lib/state-paths";
import { monitorsCommand } from "../monitors";
import { sessionCommand, type SessionArgs } from "../session";

/** Everything runs in shellSession's temp HOME; "alpha" is this test's own process. */
let s: ReturnType<typeof shellSession>;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { id = SID; s = shellSession(); s.registry(); log = spyOn(console, "log").mockImplementation(() => {}); });
afterEach(() => { log.mockRestore(); s.end(); });
/** Each case in a session of its own. */
const cases = (all: Record<string, () => unknown>) => inTurn(all, () => { s.end(); s = shellSession(); s.registry(); });

const WATCH = "sleep 202";
const TOO_MUCH = "[Monitor stopped — too much output (1 events suppressed over 30s). Restart with a more selective source.]";
const AGO = 15 * 60_000;
/** Called and answered as Claude Code writes it, 16 minutes ago; its session is older. */
const watch = (id: string, { command = WATCH, at = Date.now() - AGO - 60_000 } = {}) => {
  s.registry({ startedAt: at - 60_000 });
  s.called(id, command, { name: "Monitor", at, input: { description: `watch ${id}`, timeout_ms: 5000 } });
  s.answered(id, `Monitor started (task ${id}task, timeout 5000ms).`, { taskId: `${id}task`, timeoutMs: 5000 }, { at });
};
const event = (id: string, line: string, at = Date.now() - AGO) => s.note(`<task-id>${id}task</task-id>\n<summary>Monitor event: "x"</summary>\n<event>${line}</event>`, at);
const shell = () => s.run(WATCH, { sink: "pipe" });
/** With its command, that would outlive it. */
const end = async ({ proc }: { proc: Bun.Subprocess }) => {
  for (const pid of [...childPids(proc.pid), proc.pid]) process.kill(pid, 9);
  await proc.exited;
};

/** The session's id now: a /clear gives it another. */
let id = SID;
const terminal = async () => ((await monitorsCommand.execute({ target: id } as never)) as any).data.map((m: any) => m.id);
const session = async (flags: Partial<SessionArgs> = {}) => (await sessionCommand.execute({ target: id, ...flags } as SessionArgs)) as any;
/** The ids in all three lists, that must agree. */
const lists = async () => {
  const ids = await terminal();
  expect((await session()).data.monitors.map((m: any) => m.id)).toEqual(ids);
  const page = await fetchMonitorProjections({ execute: ({ command }) => (command === "sessions" ? { data: [{ sessionId: id }] } : session()) });
  expect(page.monitors.map((m) => m.id.split(":").at(-1))).toEqual(ids);
  return ids;
};

describe("the lists of running Monitors", () => {
  const ends: Record<string, () => unknown> = {
    "too much output": () => event("m", TOO_MUCH),
    "expired": () => event("m", "[Monitor expired after 5s with 5 events delivered. Re-arm it.]"),
    "timed out": () => event("m", "Monitor timed out with no events delivered."),
    "a task-notification": () => s.note('<task-id>mtask</task-id>\n<status>completed</status>\n<summary>Monitor "x" stream ended</summary>', Date.now() - AGO),
    "TaskStop": () => {
      s.called("t", "", { name: "TaskStop", input: { task_id: "mtask" } });
      s.answered("t", '{"message":"Successfully stopped task: mtask (x)"}', { message: "Successfully stopped task: mtask (x)", task_id: "mtask" });
    },
    "TaskStop, told only as text": () => {
      s.called("t", "", { name: "TaskStop" });
      s.answered("t", '{"message":"Successfully stopped task: mtask (x)"}', undefined);
    },
    "TaskStop finds it gone already": () => {
      s.called("t", "", { name: "TaskStop" });
      s.answered("t", "<tool_use_error>No task found with ID: mtask</tool_use_error>", "Error: No task found with ID: mtask", { error: true });
    },
  };
  for (const [name, happens] of Object.entries(ends)) {
    it(`one that ended leaves them: ${name}`, async () => {
      watch("m");
      watch("other", { command: "./other" });
      expect(await lists()).toEqual(["mtask", "othertask"]);
      happens();
      expect(await lists()).toEqual(["othertask"]);
    });
  }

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
      "the words of an end from the command itself": async () => {
        watch("m");
        const run = await shell();
        event("m", TOO_MUCH);
        expect(await lists()).toEqual(["mtask"]);
        await end(run);
        expect(await lists()).toEqual([]);
      },
      "what our own Stop could not end": async () => {
        watch("m");
        const { proc } = await shell();
        const dir = join(useCodeCliDir(), "shell-stops");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "m"), JSON.stringify({ left: [[proc.pid, processFacts(proc.pid)!.start]] }));
        s.note("<task-id>mtask</task-id>\n<status>failed</status>", Date.now() - AGO);
        expect(await lists()).toEqual(["mtask"]);
        await end({ proc });
        expect(await lists()).toEqual([]);
      },
      "a status in an event": async () => {
        watch("m");
        event("m", "<status>completed</status>");
        expect(await lists()).toEqual(["mtask"]);
      },
      "the words of a TaskStop in another command's output": async () => {
        watch("m");
        for (const [id, text] of [["a", "Successfully stopped task: mtask (x)"], ["b", "No task found with ID: mtask"]] as const) {
          s.called(id, "cat notes");
          s.answered(id, text, { stdout: text, stderr: "", interrupted: false });
        }
        expect(await lists()).toEqual(["mtask"]);
      },
      "the same command lost with an earlier process of the session": async () => {
        watch("lost", { at: Date.now() - 2 * AGO });
        watch("m");
        const run = await shell();
        event("m", TOO_MUCH);
        expect(await lists()).toContain("mtask");
        await end(run);
        expect(await lists()).not.toContain("mtask");
      },
      "two of one command, both said to be over, one process gone: nobody knows which": async () => {
        watch("a");
        watch("b", { at: Date.now() - AGO - 60_000 });
        const run = await shell();
        event("a", TOO_MUCH);
        event("b", TOO_MUCH);
        expect(await lists()).toEqual(["atask", "btask"]);
        await end(run);
        expect(await lists()).toEqual([]);
      },
    }));
});
