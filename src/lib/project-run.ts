import { appendFileSync, existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  backgroundLogPath,
  cleanEnv,
  countLiveJobs,
  liveJobCount,
  MAX_LIVE_JOBS,
  registerJob,
  spawnPty,
} from "./pty";
import { describeProjects, findProject, normalizeProjectPath, readProjects, type ProjectInfo } from "./projects";
import { encodeProjectDir } from "./sessions";
import { resolvePath } from "./state-paths";

export const ProjectRunArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Project workspace path, directory name, or unique path suffix; defaults to the current working directory",
    ),
  project: z
    .string()
    .optional()
    .describe("Project workspace path, directory name, or unique path suffix (default: current working directory)"),
  cmd: z
    .string()
    .min(1)
    .optional()
    .describe("Shell command to run in the resolved project cwd"),
  detach: z
    .boolean()
    .optional()
    .default(false)
    .describe("Run the command in the background (detach), mirroring the web Run in background"),
  keepAlive: z
    .boolean()
    .optional()
    .default(false)
    .describe("Keep the spawnPty logger alive (web/server-owned detach); CLI-owned detach uses script recorder"),
  detachOwner: z
    .string()
    .optional()
    .describe("Who owns the detach: 'server'/'web'/'keepalive' keeps spawnPty; 'cli' (default) uses script recorder"),
  kind: z
    .string()
    .optional()
    .describe("Job kind (e.g. 'session'); session jobs stay live and are exempt from MAX_LIVE_JOBS"),
  watchScreen: z
    .boolean()
    .optional()
    .describe("Materialize the xterm buffer at registration so the final frame survives an early exit (web screen polling)"),
});

export type ProjectRunArgs = z.infer<typeof ProjectRunArgsSchema>;

interface DetachedHostInput {
  logPath: string;
  cwd: string;
  command: string;
  resultPath: string;
  kind?: string;
  watchScreen?: boolean;
}

export interface ProjectRunDeps {
  spawnDetachedHost?: (input: DetachedHostInput) => Promise<{ jobId: string; pid: number }>;
  spawnPtyImpl?: typeof spawnPty;
  registerJobImpl?: typeof registerJob;
  countLiveJobsImpl?: typeof countLiveJobs;
}

function ptyHostEntry(): string {
  const base = join(import.meta.dir, "../scripts/pty-host");
  return existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.js`;
}

async function waitForDetachedHost(resultPath: string): Promise<{ jobId: string; pid: number } | null> {
  // Fallback only: the normal path is the stderr "ready" line read by the
  // caller. This covers a host that died before writing it.
  for (let i = 0; i < 100; i++) {
    try {
      const started = JSON.parse(readFileSync(resultPath, "utf8"));
      if (typeof started?.jobId === "string" && typeof started?.pid === "number") return started;
    } catch { /* not ready yet */ }
    await Bun.sleep(20);
  }
  return null;
}

function readDetachedResult(resultPath: string): { jobId: string; pid: number } | null {
  try {
    const started = JSON.parse(readFileSync(resultPath, "utf8"));
    if (typeof started?.jobId === "string" && typeof started?.pid === "number") return started;
  } catch { /* not written */ }
  return null;
}

async function spawnDetachedHost(input: DetachedHostInput): Promise<{ jobId: string; pid: number }> {
  // A result left by an earlier run would be read as this run's startup signal.
  try { unlinkSync(input.resultPath); } catch { /* no stale result */ }
  const proc = Bun.spawn(
    [
      process.execPath,
      ptyHostEntry(),
      input.logPath,
      input.cwd,
      input.command,
      input.resultPath,
      input.kind ?? "",
      ...(input.watchScreen ? ["--watch-screen"] : []),
    ],
    {
      cwd: input.cwd,
      env: cleanEnv(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      detached: true,
    },
  );
  let stderr = "";
  let ready = false;
  const reader = proc.stderr.getReader();
  const capture = (async () => {
    const decoder = new TextDecoder();
    try {
      while (stderr.length < 8192) {
        const { done, value } = await reader.read();
        if (done) break;
        stderr += decoder.decode(value);
        // The host announces startup on stderr once its result file is
        // written; waiting on the pipe costs no poll quantum.
        if (stderr.includes("ready\n")) { ready = true; break; }
      }
    } catch { /* host exited */ }
  })();
  try { proc.unref(); } catch { /* ignore */ }
  // Race the readiness line against the host exiting: a host that dies early
  // closes the pipe, which ends capture instead of waiting out a timeout.
  await capture;
  const started = ready ? readDetachedResult(input.resultPath) : await waitForDetachedHost(input.resultPath);
  try { await reader.cancel(); } catch { /* already closed */ }
  if (!started) {
    const detail = stderr.trim();
    throw new Error(`detached PTY host did not start${detail ? `: ${detail}` : ""}`);
  }
  return started;
}

function detachedResult(cwd: string, jobId: string, pid: number, log: string) {
  return {
    success: true as const,
    background: true as const,
    message: `Started in background\nPID: ${pid}\nLog: ${log}\njobId: ${jobId}`,
    data: { cwd, background: true, jobId, pid, log },
  };
}

export async function runProjectCommand(args: ProjectRunArgs, deps?: ProjectRunDeps) {
  const targetRaw = args.project ?? args.target;
  const resolved = await resolveProject(targetRaw);
  if (!resolved.ok) {
    return {
      success: false,
      message: resolved.message,
      data: { statusCode: projectRunErrorStatus(resolved.message) },
    };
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

  if (args.detach) {
    const logPath = backgroundLogPath();
    const startedAt = Date.now();

    const serverOwned =
      args.keepAlive === true ||
      args.detachOwner === "server" ||
      args.detachOwner === "web" ||
      args.detachOwner === "keepalive";

    // Background jobs are owned by a detached pty-host, so the process-local
    // registry says nothing about them; enforce the cap from the journal.
    const detachLiveCount = serverOwned
      ? liveJobCount()
      : await (deps?.countLiveJobsImpl ?? countLiveJobs)();
    if (detachLiveCount >= MAX_LIVE_JOBS) {
      return {
        success: false,
        message: "too many live jobs; wait for one to finish",
        data: { statusCode: 429 },
      };
    }

    if (serverOwned) {
      const queue: Uint8Array[] = [];
      let headerDone = false;

      const spawn = deps?.spawnPtyImpl ?? spawnPty;
      const register = deps?.registerJobImpl ?? registerJob;
      const proc = spawn(command, proj.cwd, (data) => {
        if (headerDone) {
          try { appendFileSync(logPath, Buffer.from(data)); } catch { /* ignore */ }
        } else {
          queue.push(data);
        }
      });

      const jobId = await register(proc, logPath, {
        cwd: proj.cwd,
        command,
        background: true,
        kind: args.kind,
        watchScreen: args.watchScreen === true,
        owner: "server",
      });

      const header =
        `Command: ${command}\n` +
        `Cwd: ${proj.cwd}\n` +
        `JobId: ${jobId}\n` +
        `StartedAt: ${new Date(startedAt).toISOString()}\n` +
        `---\n`;
      writeFileSync(logPath, header);
      while (queue.length > 0) {
        const chunk = queue.shift()!;
        try { appendFileSync(logPath, Buffer.from(chunk)); } catch { /* ignore */ }
      }
      headerDone = true;

      try { proc.terminal.unref(); } catch { /* ignore */ }
      proc.unref();

      await Bun.sleep(150);

      return detachedResult(proj.cwd, jobId, proc.pid, logPath);
    }

    const resultPath = `${logPath}.result.json`;
    try {
      const started = await (deps?.spawnDetachedHost ?? spawnDetachedHost)({
        logPath,
        cwd: proj.cwd,
        command,
        resultPath,
        kind: args.kind,
        watchScreen: args.watchScreen === true,
      });
      return detachedResult(proj.cwd, started.jobId, started.pid, logPath);
    } catch (e) {
      return {
        success: false,
        message: `Failed to start detached PTY: ${String(e)}`,
        data: { statusCode: 500 },
      };
    }
  }

  const spawn = deps?.spawnPtyImpl ?? spawnPty;
  const register = deps?.registerJobImpl ?? registerJob;
  const chunks: Uint8Array[] = [];
  const proc = spawn(command, proj.cwd, (data) => {
    chunks.push(data);
  });
  const jobId = await register(proc, undefined, { cwd: proj.cwd, command, background: false });
  const code = await proc.exited;
  const text = Buffer.concat(chunks).toString();

  const message = `${text}\n[exit code: ${code ?? 0}]\n`;

  return {
    success: code === 0,
    message,
    data: { cwd: proj.cwd, jobId, exitCode: code ?? 0 },
  };
}

export function projectRunErrorStatus(message: string): number {
  if (message.includes("Command required")) return 400;
  if (message.includes("too many live jobs")) return 429;
  if (message.includes("ambiguous")) return 409;
  if (message.includes("No project matches")) return 404;
  return 500;
}

export async function resolveProject(
  targetRaw: string | undefined,
  deps?: { readProjects?: () => Promise<ProjectInfo[]> },
): Promise<
  | { ok: true; proj: ProjectInfo }
  | { ok: false; message: string }
> {
  const projects = await (deps?.readProjects ?? readProjects)();
  const target = normalizeProjectPath(targetRaw ?? process.cwd());
  const matches = findProject(projects, target);

  if (matches.length > 1) {
    return {
      ok: false,
      message: `"${targetRaw ?? target}" is ambiguous; use a full path:\n${describeProjects(matches)}`,
    };
  }

  let proj: ProjectInfo | undefined = matches[0];
  if (!proj) {
    const candidate = resolvePath(target);
    if (existsSync(candidate)) {
      try {
        if (statSync(candidate).isDirectory()) {
          proj = {
            dir: encodeProjectDir(candidate),
            cwd: candidate,
            sessions: 0,
            updatedAt: 0,
          };
        }
      } catch {}
    }
    if (!proj) {
      return {
        ok: false,
        message: `No project matches "${targetRaw ?? target}".\nRun \`use-code-cli projects\` to see the available projects.`,
      };
    }
  }

  return { ok: true, proj };
}
