import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../../lib/cli-core";
import { processFacts } from "../../../lib/process-info";
import { stopForegroundCommands } from "../../../lib/session-shells";
import { stopLogPath } from "../../../lib/session-stop-log";
import { readSessionsLive } from "../../../lib/sessions";
import { currentStop, UNCERTAIN, UNCERTAIN_NORMAL } from "../../../lib/shell-stop";
import { ShellTracker } from "../../../lib/shell-tracker";
import { useCodeCliDir } from "../../../lib/state-paths";
import { quickSleep, soon } from "../../../lib/__tests__/quick-time";
import { OLD_SID, SID, shellSession } from "../../../lib/__tests__/shell-session";
import { sessionCommand, type SessionArgs } from "../session";
import { scopedEnv } from "../../../lib/testing/scoped-env";

const testEnv = scopedEnv();

/** INFO: Everything runs in the temp HOME of shellSession; "alpha" is the process of this test. */
let s: ReturnType<typeof shellSession>;
let realSleep: () => void;
beforeEach(() => { realSleep = quickSleep(); s = shellSession(); s.registry(); });
afterEach(() => { s.end(); realSleep(); });

const killed: unknown[] = [];
const run = async (flags: Partial<SessionArgs>) => {
  const execute = sessionCommand.create!({ killSession: (...a) => void killed.push(a), findPtyLaunch: async () => undefined });
  return (await execute({ target: SID, ...flags } as SessionArgs)) as { success: boolean; message: string; data?: any };
};
const background = (id: string, command: string, taskId: string, at?: number) => {
  s.started(id, command, { at });
  s.answered(id, "", { stdout: "", stderr: "", interrupted: false, backgroundTaskId: taskId }, { at });
};
const alive = (proc: Bun.Subprocess) => processFacts(proc.pid) !== undefined;

describe("session --shell-list", () => {
  it("lists what runs now, with the short id when there is one, and nothing that ended", async () => {
    const at = Date.now() - 130_000;
    s.registry({ startedAt: at - 1_000 });
    background("toolu_dev", "bun run dev", "b7ounp5qf", at);
    s.started("toolu_test", "bun test\necho done");
    background("toolu_old", "sleep 1", "b0old");
    s.note("<task-id>b0old</task-id><status>completed</status><summary>done (exit code 0)</summary>");
    const { success, message, data } = await run({ "shell-list": true });
    expect(success).toBe(true);
    expect(message.split("\n").slice(0, 3)).toEqual([
      "2 shells running in alpha",
      "b7ounp5qf   2m 10s  background  bun run dev",
      "toolu_test  0s      normal      bun test echo done",
    ]);
    expect(message).toContain("--shell-stop <id>");
    expect(data.shells.map((x: any) => [x.id, x.shortId])).toEqual([["toolu_dev", "b7ounp5qf"], ["toolu_test", "toolu_test"]]);
  });

  it("says that nothing runs, that the session is offline, or that nobody knows", async () => {
    expect((await run({ "shell-list": true })).message).toBe("No shell is running in alpha.");
    unlinkSync(s.transcript);
    const lost = await run({ "shell-list": true });
    expect([lost.success, lost.message]).toEqual([false, "The transcript of session alpha cannot be read, so its shells are not known."]);
    expect((await run({})).data.shells).toBeNull();
  });

  it("asked again by the same program, it reads only what the transcript got since", async () => {
    const ids = async () => (await run({ "shell-list": true })).data.shells.map((x: any) => x.id);
    background("toolu_one", "one", "bone");
    expect(await ids()).toEqual(["toolu_one"]);
    // REASON: The old content is blanked at the same size, so a second full read would lose toolu_one.
    writeFileSync(s.transcript, " ".repeat(readFileSync(s.transcript).length - 1) + "\n");
    background("toolu_two", "two", "btwo");
    expect(await ids()).toEqual(["toolu_one", "toolu_two"]);
  });

  it("the plain session page has one line with the count", async () => {
    expect((await run({})).message).toMatch(/^ {2}shells +none$/m);
    background("toolu_dev", "bun run dev", "b7ounp5qf");
    const page = await run({});
    expect(page.message).toMatch(/^ {2}shells +1 running · see --shell-list$/m);
    expect(page.data.shells).toBe(1);
  });
});

describe("session --shell-id", () => {
  it("shows the details and the last 100 lines, by either id", async () => {
    background("toolu_dev", "bun run dev", "b7ounp5qf");
    writeFileSync(s.taskPath("b7ounp5qf"), Array.from({ length: 150 }, (_, i) => `line ${i + 1}\n`).join(""));
    const short = await run({ "shell-id": "b7ounp5qf" });
    const lines = short.message.split("\n");
    expect(lines.slice(0, 6)).toEqual(["about toolu_dev", "$ bun run dev", "running · 0s · background · b7ounp5qf", "", "--- output (last 100 lines, earlier output left out) ---", "line 51"]);
    expect([lines.at(-1), short.data.cut]).toEqual(["line 150", true]);
    expect((await run({ "shell-id": "toolu_dev" })).data.id).toBe("toolu_dev");
  });

  it("says when there is no output, when it cannot be read, and how a command ended", async () => {
    background("toolu_quiet", "sleep 9", "bquiet");
    writeFileSync(s.taskPath("bquiet"), "");
    expect((await run({ "shell-id": "bquiet" })).message).toEndWith("No output yet.");
    background("toolu_gone", "sleep 9", "bgone");
    expect((await run({ "shell-id": "bgone" })).message).toEndWith("The output cannot be read.");
    s.started("toolu_bad", "false");
    s.answered("toolu_bad", "Exit code 3\nbroken", "Error: Exit code 3\nbroken", { error: true });
    const bad = await run({ "shell-id": "toolu_bad" });
    expect(bad.message).toContain("failed · exit 3 · 0s · normal · toolu_bad");
    expect(bad.message).toEndWith("--- output ---\nbroken");
  });

  it("says what a Stop does with it now, as the page and the list do", async () => {
    const one = await s.run("sleep 81");
    background("toolu_one", "sleep 81", one.taskId);
    s.note(`<task-id>${one.taskId}</task-id><status>failed</status><summary>failed (exit code 144)</summary>`);
    const dir = join(useCodeCliDir(), "shell-stops");
    mkdirSync(dir, { recursive: true });
    const cases: [object, string, object][] = [
      [{}, "being stopped", { state: "running", stopping: true }],
      [{ left: [[one.proc.pid, processFacts(one.proc.pid)!.start]] }, "1 of its processes still runs.", { state: "running", left: 1 }],
    ];
    for (const [note, words, facts] of cases) {
      writeFileSync(join(dir, "toolu_one"), JSON.stringify(note));
      const [list, shown] = [await run({ "shell-list": true }), await run({ "shell-id": one.taskId })];
      expect(list.message.split("\n")[1]).toEndWith(`background  sleep 81 · ${words}`);
      expect(shown.message).toContain(` · ${one.taskId} · ${words}\n`);
      expect([list.data.shells[0], shown.data]).toEqual([expect.objectContaining(facts), expect.objectContaining(facts)]);
    }
  });

  it("an id that nobody has", async () => {
    for (const flag of ["shell-id", "shell-stop"] as const) {
      const res = await run({ [flag]: "nobody" });
      expect([res.success, res.message]).toEqual([false, 'Session alpha has no shell "nobody". Try: use-code-cli session alpha --shell-list']);
    }
  });
});

describe("session --shell-stop", () => {
  const COMMAND = "sleep 78";
  const log = () => readFileSync(stopLogPath(), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  it("stops one background command by its short id, logs it, and the web page's server says stopped too", async () => {
    const [one, other] = [await s.run(COMMAND), await s.run("sleep 79")];
    background("toolu_one", COMMAND, one.taskId);
    background("toolu_other", "sleep 79", other.taskId);
    // REASON: The log must go only to its file, because the terminal shows the answer or JSON.
    const saved = { log: console.log, env: process.env.NODE_ENV };
    const printed: unknown[] = [];
    let res: Awaited<ReturnType<typeof run>>;
    try {
      console.log = (...a) => void printed.push(a);
      testEnv.set("NODE_ENV", "production");
      res = await run({ "shell-stop": one.taskId });
    } finally {
      console.log = saved.log;
      testEnv.set("NODE_ENV", saved.env);
    }
    expect(printed).toEqual([]);
    expect([res.success, res.message.split("\n")[0]]).toEqual([true, `Stopped: ${COMMAND} (${one.taskId}). The session keeps running.`]);
    expect([alive(one.proc), alive(other.proc)]).toEqual([false, true]);
    expect(log().map((e) => [e.route, e.session, e.shell, e.outcome])).toEqual([
      ["session --shell-stop", "alpha", "toolu_one", `stopping pid ${one.proc.pid}`],
      ["session --shell-stop", "alpha", "toolu_one", "stopped"],
    ]);
    expect(readFileSync(stopLogPath(), "utf8")).not.toContain(COMMAND);

    // REASON: The web server is another process and learns of the stop only from the disk, as a new
    // tracker does.
    s.note(`<task-id>${one.taskId}</task-id><status>failed</status><summary>failed (exit code 144)</summary>`);
    expect(currentStop("toolu_one")).toBeUndefined();
    const page = new ShellTracker(s.transcript);
    page.update();
    expect(page.shell("toolu_one", { online: true, status: "busy" })!.info.state).toBe("stopped");
  });

  it("stops one normal command: Claude goes on, and what it had printed is still shown", async () => {
    const command = "echo so far; sleep 77";
    s.started("toolu_n", command);
    s.started("toolu_m", "sleep 79");
    const [one, other] = [await s.run(command), await s.run("sleep 79")];
    await soon(() => readFileSync(one.file, "utf8") === "so far\n");
    expect((await run({ "shell-list": true })).message).toContain("Stop one: use-code-cli session alpha --shell-stop <id>");
    const res = await run({ "shell-stop": "toolu_n" });
    expect([res.success, res.message]).toEqual([true, `Stopped: ${command} (toolu_n). The session keeps running.\nClaude is told that it failed, goes on with its turn, and may start it again.`]);
    expect([alive(one.proc), alive(other.proc)]).toEqual([false, true]);
    expect(log().map((e) => [e.shell, e.outcome])).toEqual([["toolu_n", `stopping pid ${one.proc.pid}`], ["toolu_n", "stopped"]]);
    // INFO: Claude Code deletes the output file when a normal command ends.
    unlinkSync(one.file);
    s.answered("toolu_n", "Exit code 144\nso far", "Error: Exit code 144\nso far", { error: true });
    const shown = (await run({ "shell-id": "toolu_n" })).message;
    expect(shown).toMatch(/\nstopped · \d+s · normal · toolu_n\n[^]*\nso far$/);
    expect((await run({ "shell-stop": "toolu_n" })).message).toBe("Not stopped: The command has already ended.");
  });

  it("stopForegroundCommands stops only the normal commands it is certain of, and returns only those", async () => {
    const sure = await s.run("sleep 71");
    const twins = [await s.run("sleep 72"), await s.run("sleep 72")];
    const back = await s.run("sleep 73");
    const monitor = await s.run("sleep 74", { sink: "pipe" });
    s.started("toolu_sure", "sleep 71");
    s.started("toolu_twin", "sleep 72");
    background("toolu_back", "sleep 73", back.taskId);
    s.started("toolu_monitor", "sleep 74", { name: "Monitor" });
    s.answered("toolu_monitor", "", { taskId: monitor.taskId });
    const alpha = (await readSessionsLive()).find((x) => x.sessionId === SID)!;
    expect(await stopForegroundCommands({ ...alpha, online: false })).toEqual([]);
    expect(await stopForegroundCommands(alpha)).toEqual([{ id: "toolu_sure", command: "sleep 71" }]);
    expect([sure, ...twins, back, monitor].map((x) => alive(x.proc))).toEqual([false, true, true, true, true]);
    expect(log().map((e) => [e.route, e.shell, e.outcome])).toEqual([
      ["send-hold --stop", "toolu_sure", `stopping pid ${sure.proc.pid}`],
      ["send-hold --stop", "toolu_twin", `not stopped: ${UNCERTAIN_NORMAL}`],
      ["send-hold --stop", "toolu_sure", "stopped"],
    ]);
  });

  it("refuses an uncertain normal command, one that ended, an uncertain one and an offline session, and signals nothing", async () => {
    const [normal, twin] = [await s.run(COMMAND), await s.run(COMMAND)];
    s.started("toolu_n", COMMAND);
    background("toolu_x", "sleep 80", "b0missing");
    background("toolu_e", "true", "b0ended");
    s.note("<task-id>b0ended</task-id><status>completed</status><summary>done (exit code 0)</summary>");
    const say = async (id: string) => { const r = await run({ "shell-stop": id }); return [r.success, r.message]; };
    expect(await say("toolu_n")).toEqual([false, expect.stringContaining(`Not stopped: ${UNCERTAIN_NORMAL} From here: use-code-cli send-hold alpha --stop`)]);
    expect(await say("b0missing")).toEqual([false, expect.stringContaining("could not be identified for certain")]);
    expect(await say("b0ended")).toEqual([false, "Not stopped: The command has already ended."]);
    unlinkSync(join(s.root, ".claude", "sessions", `${process.pid}.json`));
    expect(await say("toolu_n")).toEqual([false, expect.stringContaining("is offline; none of its commands runs any more.")]);
    expect([alive(normal.proc), alive(twin.proc)]).toEqual([true, true]);
  });

  it("one from before a /clear that nothing proves: not in the list, and not stopped", async () => {
    background("toolu_old", "sleep 9", "bold");
    writeFileSync(s.transcript.replace(SID, OLD_SID), JSON.stringify({ type: "derived-from", sessions: [{ id: SID, via: "clear" }] }) + "\n");
    s.registry({ sessionId: OLD_SID });
    const { message, data } = await run({ target: OLD_SID, "shell-list": true });
    expect([message, data.shells, data.ended.map((x: any) => x.state)]).toEqual(["No shell is running in alpha.", [], ["unknown"]]);
    expect((await run({ target: OLD_SID, "shell-stop": "bold" })).message).toBe(`Not stopped: ${UNCERTAIN}`);
    expect((await run({ target: OLD_SID, "shell-id": "bold" })).message.split("\n")[2]).toBe("unknown · background · bold");
  });

  it("never together with another action: nothing is done", async () => {
    const one = await s.run(COMMAND);
    background("toolu_one", COMMAND, one.taskId);
    const id = one.taskId;
    const mixes: Partial<SessionArgs>[] = [
      { "shell-stop": id, "shell-id": id }, { "shell-stop": id, "shell-list": true }, { "shell-stop": id, stop: true },
      { "shell-list": true, delete: true }, { "shell-id": id, "delete-all": true, force: true }, { "shell-list": true, "only-latest": true },
      { "shell-list": true, rename: "beta" }, { "shell-stop": id, "stop-all-monitor": true }, { "shell-list": true, duplicate: true }, { "shell-id": id, cwd: "/x" },
    ];
    for (const mix of mixes) {
      const res = await run(mix);
      expect([res.success, res.message]).toEqual([false, expect.stringMatching(/^Use only one of these at a time: --shell.*, --.*Nothing was done\.$/)]);
    }
    expect([alive(one.proc), killed]).toEqual([true, []]);
  });

  it("forgets old stops, and never takes a path for an id", async () => {
    const dir = join(useCodeCliDir(), "shell-stops");
    const stop = async (id: string) => {
      const one = await s.run(COMMAND);
      background(id, COMMAND, one.taskId);
      expect((await run({ "shell-stop": id })).success).toBe(true);
    };
    await stop("toolu_first");
    utimesSync(join(dir, "toolu_first"), new Date(0), new Date(0));
    await stop("toolu_second");
    await stop("../toolu_path");
    expect(readdirSync(dir)).toEqual(["toolu_second"]);
    expect(readdirSync(useCodeCliDir()).filter((f) => f.includes("toolu_path"))).toEqual([]);
  });
});

describe("session --shell-id --follow", () => {
  /** REASON: The real command line runs in this process, because starting a new one takes 300 ms. */
  const follow = async (flags: string[], during: () => unknown) => {
    let out = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      const cli = runCli(["session", SID, "--shell-id", "bdev", "--follow", ...flags]);
      await soon(() => out.includes("one"));
      await during();
      expect(await cli).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    return out;
  };
  const during = () => {
    appendFileSync(s.taskPath("bdev"), "two\n");
    s.note("<task-id>bdev</task-id><status>failed</status><summary>x failed with exit code 3</summary>");
  };
  const begin = () => { background("toolu_dev", "bun run dev", "bdev"); writeFileSync(s.taskPath("bdev"), "one\n"); };

  it("prints what is there, what comes, and how it ended; --json: a message per line", async () => {
    begin();
    expect(await follow([], during)).toBe("one\ntwo\n\n--- failed · exit 3 ---\n");
    s.end();
    s = shellSession();
    s.registry();
    begin();
    const messages = (await follow(["--json"], during)).trim().split("\n").map((line) => JSON.parse(line));
    expect(messages.map((m) => [m.type, m.text ?? m.shell.state])).toEqual([["output", "one\n"], ["output", "two\n"], ["end", "failed"]]);
  });

  it("needs a shell that is known, and --shell-id", async () => {
    expect((await run({ "shell-id": "nobody", follow: true })).success).toBe(false);
    expect((await run({ follow: true })).message).toBe("--follow needs --shell-id <id>. Nothing was done.");
  });
});
