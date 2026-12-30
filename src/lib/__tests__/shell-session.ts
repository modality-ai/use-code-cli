import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { endShells, type TestShell } from "./shell-guard";
import { encodeProjectDir } from "../sessions";
import { createEnv } from "../testing/scoped-env";


/**
 * A session with shells, in temp folders only: Claude Code's transcript records
 * (shapes measured with 2.1.352), its task files, and real shells started the
 * way it starts them. This test process stands for the session's process.
 */
export const SID = "11111111-1111-4111-8111-111111111111";
export const OLD_SID = "22222222-2222-4222-8222-222222222222";

/** Ends the shells of a run that is cut short: it reads the end of its input when this process is gone, however that ends. */
let guarding: Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined;
function guard(news: { began: TestShell } | { ended: TestShell[] }): void {
  if (!guarding || guarding.exitCode !== null || guarding.signalCode !== null) {
    // Away from the terminal's Ctrl+C.
    guarding = Bun.spawn([process.execPath, join(import.meta.dir, "shell-guard.ts")], { detached: true, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    guarding.unref();
  }
  guarding.stdin.write(JSON.stringify(news) + "\n");
  guarding.stdin.flush();
}

export function shellSession() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shell-session-")));
  const testEnv = createEnv();
  testEnv.set("HOME", root);
  testEnv.set("CLAUDE_CONFIG_DIR", join(root, ".claude"));
  testEnv.set("CLAUDE_CODE_TMPDIR", join(root, "tmp"));
  const cwd = join(root, "proj");
  const project = encodeProjectDir(cwd);
  const transcript = join(root, ".claude", "projects", project, `${SID}.jsonl`);
  const temp = join(root, "tmp", `claude-${process.getuid!()}`, project);
  mkdirSync(join(root, ".claude", "projects", project), { recursive: true });
  mkdirSync(join(root, ".claude", "sessions"), { recursive: true });
  writeFileSync(transcript, "");
  const shells: TestShell[] = [];
  let tasks = 0;

  const add = (...records: object[]) => appendFileSync(transcript, records.map((r) => JSON.stringify(r) + "\n").join(""));
  const iso = (ms: number) => new Date(ms).toISOString();
  const taskPath = (id: string, sid = SID) => {
    mkdirSync(join(temp, sid, "tasks"), { recursive: true });
    return join(temp, sid, "tasks", `${id}.output`);
  };
  return {
    root, project, transcript, temp, add, taskPath,
    registry: (over: object = {}) =>
      writeFileSync(join(root, ".claude", "sessions", `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SID, cwd, startedAt: Date.now() - 60_000, procStart: "Sat Dec 26 00:39:30 2026", version: "2.1.352", kind: "interactive", name: "alpha", nameSource: "user", status: "busy", updatedAt: 1, ...over })),
    started: (id: string, command: string, { at = Date.now(), name = "Bash", input = {} }: { at?: number; name?: string; input?: object } = {}) =>
      add({ type: "call-started", sessionId: SID, timestamp: iso(at), toolUseId: id, name, input: { command, description: `about ${id}`, ...input } }),
    called: (id: string, command: string, { at = Date.now(), name = "Bash", input = {}, ...over }: { at?: number; name?: string; input?: object; isSidechain?: boolean } = {}) =>
      add({ type: "assistant", isSidechain: false, timestamp: iso(at), message: { role: "assistant", content: [{ type: "tool_use", id, name, input: { command, ...input } }] }, ...over }),
    answered: (id: string, content: string, toolUseResult: unknown, { at = Date.now(), error = false } = {}) =>
      add({ type: "user", isSidechain: false, timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: error }] }, toolUseResult }),
    note: (body: string, at = Date.now()) =>
      add({ type: "queue-operation", operation: "enqueue", timestamp: iso(at), sessionId: SID, content: `<task-notification>\n${body}\n</task-notification>` }),
    /** A real shell with this command, its output in a task file. */
    async run(command: string, { sid = SID, sink, detached = true, snapshot }: { sid?: string; sink?: "pipe"; detached?: boolean; snapshot?: string } = {}) {
      const file = taskPath(`b${++tasks}task`, sid);
      writeFileSync(file, "");
      // A login session of its own, and another process group for the command: as Claude Code does.
      const line = `${snapshot ? `source ${snapshot} 2>/dev/null || true && ` : ""}set -m; true && eval '${command.replaceAll("'", `'"'"'`)}' < /dev/null && true`;
      guard({ began: { file } });
      const proc = Bun.spawn(["/bin/bash", "-c", line], { cwd: root, detached, stdin: "ignore", stdout: sink ?? Bun.file(file), stderr: "ignore" });
      shells.push({ file, pid: proc.pid });
      guard({ began: { file, pid: proc.pid } });
      return { file, taskId: `b${tasks}task`, proc };
    },
    end() {
      endShells(shells);
      if (shells.length > 0) guard({ ended: shells.splice(0) });
      testEnv.restore();
    },
  };
}
