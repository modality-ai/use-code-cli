import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { ProjectRunArgsSchema, projectRunErrorStatus, resolveProject, type ProjectRunArgs } from "../../lib/project-run";
import { spawnPty, registerJob, liveJobCount, MAX_LIVE_JOBS } from "../../lib/pty";
import { consumeStreamToWriter, getProjectRunStreamMode } from "../../lib/project-run-stream-mode";
import { formatJSONL } from "modality-cli-kit";

interface ProjectRunStreamDeps {
  spawnPtyImpl?: typeof spawnPty;
  registerJobImpl?: typeof registerJob;
}

async function projectRunStream(args: ProjectRunArgs, deps?: ProjectRunStreamDeps) {
  const resolved = await resolveProject(args.project ?? args.target);
  if (!resolved.ok) {
    return { success: false, message: resolved.message, data: { statusCode: projectRunErrorStatus(resolved.message) } };
  }
  const proj = resolved.proj;

  const command = (args.cmd ?? "").trim();
  if (!command) {
    return {
      success: false,
      message: "Command required. Usage: use-code-cli project-run [project] --- <command>",
      data: { statusCode: 400 },
    };
  }

  if (liveJobCount() >= MAX_LIVE_JOBS) {
    return {
      success: false,
      message: "too many live jobs; wait for one to finish",
      data: { statusCode: 429 },
    };
  }

  const spawn = deps?.spawnPtyImpl ?? spawnPty;
  const register = deps?.registerJobImpl ?? registerJob;
  const pending: Uint8Array[] = [];
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  // Event queue for JSONL mode: PTY chunks and process exit are distinct kinds.
  type StreamEvent =
    | { kind: "chunk"; data: Uint8Array }
    | { kind: "exit"; code: number | null }
    | { kind: "error"; err: unknown };
  const events: StreamEvent[] = [];
  let notifyResolve: (() => void) | null = null;
  function pushEvent(e: StreamEvent) {
    events.push(e);
    if (notifyResolve) {
      const r = notifyResolve;
      notifyResolve = null;
      r();
    }
  }
  function waitForEvent(): Promise<void> {
    return new Promise((res) => {
      notifyResolve = res;
    });
  }

  const proc = spawn(command, proj.cwd, (data) => {
    if (controllerRef) {
      try { controllerRef.enqueue(data); } catch { /* stream gone */ }
    } else pending.push(data);
    pushEvent({ kind: "chunk", data });
  });
  const jobId = await register(proc, undefined, {
    cwd: proj.cwd,
    command,
    background: false,
    watchScreen: args.watchScreen === true,
  });

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (pending.length > 0) {
        controller.enqueue(Buffer.concat(pending.splice(0, pending.length)));
      }
      const encoder = new TextEncoder();
      proc.exited.then((code) => {
        try { controller.enqueue(encoder.encode(`\n[exit code: ${code ?? 0}]\n`)); } catch { /* stream gone */ }
        try { controller.close(); } catch { /* stream gone */ }
        pushEvent({ kind: "exit", code: code ?? 0 });
      }).catch((err) => {
        try { controller.enqueue(encoder.encode(`\nError: ${err}\n`)); } catch { /* stream gone */ }
        try { controller.close(); } catch { /* stream gone */ }
        pushEvent({ kind: "error", err });
      });
    },
  });

  const mode = (args as { jsonl?: boolean }).jsonl ? "jsonl" : getProjectRunStreamMode();
  if (mode === "raw") {
    await consumeStreamToWriter(stream, { write: (chunk) => { process.stdout.write(chunk); } });
  } else if (mode === "jsonl") {
    const decoder = new TextDecoder();
    // Consume distinct upstream events: PTY chunks then a single terminal event.
    while (true) {
      while (events.length > 0) {
        const ev = events.shift()!;
        if (ev.kind === "chunk") {
          const text = decoder.decode(ev.data, { stream: true });
          if (text) {
            const envelope = { success: true, message: text, done: false, data: { cwd: proj.cwd, jobId, pid: proc.pid } };
            process.stdout.write(formatJSONL(envelope) + "\n");
          }
        } else if (ev.kind === "exit") {
          const code = ev.code ?? 0;
          const tail = decoder.decode();
          if (tail) {
            const chunkEnv = { success: true, message: tail, done: false, data: { cwd: proj.cwd, jobId, pid: proc.pid } };
            process.stdout.write(formatJSONL(chunkEnv) + "\n");
          }
          const success = code === 0;
          const terminalMsg = `\n[exit code: ${code}]\n`;
          const termEnv: any = {
            success,
            message: terminalMsg,
            done: true,
            data: { cwd: proj.cwd, jobId, pid: proc.pid, exitCode: code, doneReason: "exit" },
          };
          if (!success) {
            termEnv.error = { code: "E_COMMAND_FAILED", message: `Command exited with code ${code}` };
          }
          process.stdout.write(formatJSONL(termEnv) + "\n");
          return undefined as unknown as void;
        } else if (ev.kind === "error") {
          const tail = decoder.decode();
          if (tail) {
            const chunkEnv = { success: true, message: tail, done: false, data: { cwd: proj.cwd, jobId, pid: proc.pid } };
            process.stdout.write(formatJSONL(chunkEnv) + "\n");
          }
          const errText = String(ev.err);
          const termEnv = {
            success: false,
            message: `\nError: ${errText}\n`,
            done: true,
            data: { cwd: proj.cwd, jobId, pid: proc.pid, exitCode: null, doneReason: "error" },
            error: { code: "E_STREAM_ERROR", message: errText },
          };
          process.stdout.write(formatJSONL(termEnv) + "\n");
          return undefined as unknown as void;
        }
      }
      await waitForEvent();
    }
  }

  if (mode !== "none") {
    return undefined as unknown as { success: true; message: string; data: { cwd: string; jobId: string; pid: number; stream: ReadableStream<Uint8Array> } };
  }
  return {
    success: true,
    message: "started",
    data: { cwd: proj.cwd, jobId, pid: proc.pid, stream },
  };
}

const ProjectRunStreamArgsSchema = ProjectRunArgsSchema.extend({
  jsonl: z.boolean().optional().describe("Output in JSON Lines format"),
});

export const projectRunStreamCommand: CLICommand & {
  _internal: { projectRunStream: typeof projectRunStream };
} = {
  name: "project-run-stream",
  aliases: ["project-run-stream"],
  description: "Run a shell command in a resolved project's working directory with streaming PTY output",
  inputSchema: ProjectRunStreamArgsSchema,
  positionalKeys: ["target"],
  execute: (args: ProjectRunArgs) => projectRunStream(args),
  _internal: { projectRunStream },
};
