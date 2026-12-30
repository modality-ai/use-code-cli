import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { OLD_SID, SID, shellSession } from "../../../../../../lib/__tests__/shell-session";
import { quickSse } from "../../../../../../lib/__tests__/quick-time";
import { until } from "../../../../../../lib/__tests__/until";
import { aiTool } from "../../../../../../scripts/index";
import { GET, POST } from "../route";

let s: ReturnType<typeof shellSession>;
let open: AbortController[] = [];
let realPolls: () => void;
beforeEach(() => { realPolls = quickSse(); s = shellSession(); s.registry(); });
afterEach(() => { realPolls(); for (const c of open.splice(0)) c.abort(); s.end(); });

const OK = { stdout: "", stderr: "", interrupted: false };

async function connect(id: string, query: Record<string, string> = {}, handler = GET) {
  const c = new AbortController();
  open.push(c);
  const res = await handler(new Request(`http://localhost/my/api/session/shell?${new URLSearchParams({ name: SID, id, ...query })}`, { method: handler === POST ? "POST" : "GET", signal: c.signal }));
  if (!res.ok) return { status: res.status, next: async (): Promise<any> => null };
  const reader = res.body!.getReader();
  let buffer = "";
  /** The next message; null when the stream closed. */
  const next = async (): Promise<any> => {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return JSON.parse(frame.slice(6));
      }
      const { value, done } = await reader.read();
      if (done) return null;
      buffer += new TextDecoder().decode(value);
    }
  };
  return { status: res.status, next };
}
const background = (id: string, taskId: string) => { s.started(id, "x"); s.answered(id, "", { ...OK, backgroundTaskId: taskId }); };

describe("the output of one shell", () => {
  it("a running command: what is there, what comes, its end, and then the stream closes", async () => {
    const command = "echo one; sleep 20";
    s.started("a", command);
    const { file } = await s.run(command);
    while (!(await Bun.file(file).text())) await Bun.sleep(5);
    const stream = await connect("a", {}, POST);
    expect(await stream.next()).toEqual({ type: "output", text: "one\n", cut: false, reset: true });
    appendFileSync(file, "10%\r");
    appendFileSync(file, "20%");
    expect(await stream.next()).toEqual({ type: "output", text: "20%", cut: false, reset: false });
    appendFileSync(file, "\r30%");
    expect(await stream.next()).toEqual({ type: "output", text: "30%", cut: false, reset: false, back: 3 });
    // The last words and the end come together: Claude Code removes the file before it writes the result.
    appendFileSync(file, "\nlast\n");
    rmSync(file);
    s.answered("a", "Exit code 1\nall of it", "Error: Exit code 1\nall of it", { error: true });
    expect(await stream.next()).toEqual({ type: "output", text: "\nlast\n", cut: false, reset: false });
    expect(await stream.next()).toMatchObject({ type: "end", shell: { id: "a", state: "failed", exitCode: 1 } });
    expect(await stream.next()).toBeNull();
  });

  it("an ended one whose file is gone: the transcript's result", async () => {
    s.started("a", "x");
    s.answered("a", "all", { ...OK, stdout: "all", stderr: "err" });
    const stream = await connect("a");
    expect(await stream.next()).toMatchObject({ type: "end", shell: { state: "finished", exitCode: 0, readable: false }, result: "all\nerr" });
    expect(await stream.next()).toBeNull();
  });

  it("each connection starts with all of it again; an ended background command still has its file", async () => {
    writeFileSync(s.taskPath("bg1"), "out\n\n[exited with code 0]\n");
    background("a", "bg1");
    for (let i = 0; i < 2; i++) expect(await (await connect("a")).next()).toEqual({ type: "output", text: "out\n", cut: false, reset: true });
    s.note("<task-id>bg1</task-id>\n<status>completed</status>\n<summary>x completed (exit code 0)</summary>");
    const stream = await connect("a");
    expect(await stream.next()).toMatchObject({ type: "output", text: "out\n", reset: true });
    const end = await stream.next();
    expect([end.type, end.shell.state, "result" in end]).toEqual(["end", "finished", false]);
  });

  it("no certain file: unreadable, and the stream closes", async () => {
    s.started("a", "sleep 21");
    const stream = await connect("a");
    expect(await stream.next()).toEqual({ type: "unreadable" });
    expect(await stream.next()).toBeNull();
  });

  it("a page that is closed ends the looking, and lets go of the file", async () => {
    writeFileSync(s.taskPath("bg1"), "out\n");
    background("a", "bg1");
    const execute = spyOn(aiTool, "execute");
    try {
      await (await connect("a")).next();
      const { follow } = (await execute.mock.results[0]!.value as any).data;
      const { reader } = follow;
      expect([reader.open, follow.over]).toEqual([true, false]);
      open.at(-1)!.abort();
      await until(() => expect([reader.open, follow.over]).toEqual([false, true]));
    } finally {
      execute.mockRestore();
    }
  });

  it("the session ends: its shell has stopped", async () => {
    writeFileSync(s.taskPath("bg1"), "out\n");
    background("a", "bg1");
    const stream = await connect("a");
    await stream.next();
    s.registry({ procStart: "another process", sessionId: OLD_SID });
    expect(await stream.next()).toMatchObject({ type: "end", shell: { state: "stopped" } });
  });

  it("an open one goes on over a /clear, and ends when its end is told in the new transcript", async () => {
    const run = await s.run("sleep 206");
    background("a", run.taskId);
    writeFileSync(run.file, "out\n");
    const stream = await connect("a");
    await stream.next();
    const next = s.transcript.replace(SID, OLD_SID);
    writeFileSync(next, JSON.stringify({ type: "derived-from", sessions: [{ id: SID, via: "clear" }] }) + "\n");
    s.registry({ sessionId: OLD_SID, status: "shell" });
    appendFileSync(run.file, "more\n");
    expect(await stream.next()).toMatchObject({ type: "output", text: "more\n" });
    appendFileSync(next, JSON.stringify({ type: "queue-operation", timestamp: new Date().toISOString(), content: `<task-notification><task-id>${run.taskId}</task-id><status>failed</status><summary>x failed with exit code 3</summary></task-notification>` }) + "\n");
    expect(await stream.next()).toMatchObject({ type: "end", shell: { id: "a", state: "failed", exitCode: 3 } });
  });

  it("finds the session by its process, as after /clear; anything unknown is 404", async () => {
    background("a", "bg1");
    const status = async (id: string, query = {}) => (await connect(id, query)).status;
    expect(await status("a", { name: OLD_SID, process: `${process.pid}@Sat Dec 26 00:39:30 2026` })).toBe(200);
    expect([await status("a", { name: OLD_SID }), await status("../a"), await status("")]).toEqual([404, 404, 400]);
  });
});
