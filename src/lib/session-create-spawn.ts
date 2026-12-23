import { resolveAgentBin } from "./agent-bin";
import { whichBinary, type Which } from "./whichBin";
import { runProjectCommand, type ProjectRunArgs } from "./project-run";
import { encodeProjectDir } from "./sessions";
import { spawnPty, type PtyProc } from "./pty";
import { unquoteAgentBin } from "./agent-command";

interface BuildSpawnCommandInput {
  name: string;
  id: string;
  claudeBin: string;
  resume?: boolean;
  /** Extra command-line words (e.g. `James --model opus`), appended last. */
  args?: string;
}

interface ProjectRunResponse {
  success?: boolean;
  message?: string;
  data?: { log?: string; logPath?: string; jobId?: string; pid?: number };
  result?: { log?: string; logPath?: string; jobId?: string; pid?: number };
}

export interface SpawnSessionInput {
  projectTarget: string;
  name: string;
  id: string;
  resume?: boolean;
  /** Per-session agent binary override; default: project config → GLOBAL_AGENT_BIN → use-code-cli config → which claude. */
  agentBin?: string;
  /** Extra command-line words for the agent, e.g. `James` (a prompt) or `--model opus`. */
  args?: string;
  which?: Which;
  projectRun?: (args: ProjectRunArgs) => Promise<ProjectRunResponse>;
}

export interface SpawnSessionResult {
  success: boolean;
  command?: string;
  logPath?: string;
  jobId?: string;
  pid?: number;
  message?: string;
}

const SAFE_COMMAND_WORD_RE = /^[A-Za-z0-9_./][A-Za-z0-9_@%+=:,./-]*$/;

const quote = (value: string): string =>
  "'" + String(value).replace(/'/g, "'\\''") + "'";

/** The executable as one shell word: bare when safe, else single-quoted. */
function shellCommandWord(bin: string): string {
  // Bash skips alias/function expansion for a quoted command word; keep safe command words bare.
  return SAFE_COMMAND_WORD_RE.test(bin) ? bin : quote(bin);
}

export function buildSpawnCommand(input: BuildSpawnCommandInput): string {
  const commandWord = shellCommandWord(String(input.claudeBin));
  const sessionIdFlag = input.resume ? "" : ` --session-id ${quote(input.id)}`;
  const resumeFlag = input.resume ? ` --resume ${quote(input.id)}` : "";
  // No --bg: the session must run in the foreground PTY so the job stays live
  // (visible in `ps`, attachable, and linked to its session pid).
  // The managed flags come first so args (e.g. a prompt such as `James`, or a
  // later --model) can override defaults; claude takes the last value it sees.
  const extraArgs = String(input.args ?? "").trim();
  return `${commandWord} --name ${quote(input.name)}${sessionIdFlag}${resumeFlag}${extraArgs ? ` ${extraArgs}` : ""}`;
}

export interface RunAgentHelpInput {
  /** Agent binary; may be quoted when its path contains spaces. */
  bin: string;
  cwd?: string;
  timeoutMs?: number;
  /** Injectable for tests. */
  spawnImpl?: typeof spawnPty;
  /** Injectable for tests: a fake proc's pid is no real process group. */
  killImpl?: (proc: PtyProc) => void;
}

export interface RunAgentHelpResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

const HELP_TIMEOUT_MS = 5000;
const HELP_MAX_OUTPUT = 20000;

/** Kill the help run's whole process group, so a child it forked dies too. */
function killProcessGroup(proc: PtyProc): void {
  try { process.kill(-proc.pid, "SIGKILL"); } catch {
    try { proc.kill(); } catch { /* already gone */ }
  }
}

/**
 * Run `<bin> --help` inside the same PTY machinery as a session (spawnPty),
 * collecting its output. A PTY matters here: many CLIs only print their full
 * help (colors, wrapped sections) when stdout is a terminal.
 *
 * No job is registered: this is a one-shot read that never appears in
 * `use-code-cli ps`. On timeout the process group is killed and whatever was
 * captured so far is returned.
 */
export async function runAgentHelp(input: RunAgentHelpInput): Promise<RunAgentHelpResult> {
  const executable = unquoteAgentBin(input.bin);
  const cwd = input.cwd || process.cwd();
  const timeoutMs = input.timeoutMs ?? HELP_TIMEOUT_MS;
  const spawn = input.spawnImpl ?? spawnPty;

  const chunks: Uint8Array[] = [];
  const proc = spawn(`${shellCommandWord(executable)} --help`, cwd, (data) => {
    chunks.push(data);
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
    void proc.exited.then(() => resolve(false), () => resolve(false));
  });
  clearTimeout(timer);

  if (timedOut) {
    (input.killImpl ?? killProcessGroup)(proc);
    // Bounded: a child that ignores the kill must not hold the request open.
    await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(1000)]);
  }

  const output = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString().slice(0, HELP_MAX_OUTPUT);
  return { code: timedOut ? null : (proc.exitCode ?? null), output, timedOut };
}

/**
 * Shell exit codes that mean the bin never ran (127: not found, 126: not
 * executable): its "help" output is only the shell's error, never the agent's.
 */
export function agentHelpFailure(bin: string, result: RunAgentHelpResult): string | null {
  if (result.code === 127) return `\`${bin}\` was not found (exit 127).`;
  if (result.code === 126) return `\`${bin}\` is not executable (exit 126).`;
  return null;
}

export async function spawnSession(input: SpawnSessionInput): Promise<SpawnSessionResult> {
  const which = input.which ?? whichBinary;
  // The bin may arrive quoted (a path with spaces); buildSpawnCommand quotes it itself.
  const claudeBin = unquoteAgentBin(
    input.agentBin?.trim() || resolveAgentBin(encodeProjectDir(input.projectTarget), which).bin,
  );
  if (!claudeBin) {
    return { success: false, message: "claude binary not found on PATH" };
  }

  const command = buildSpawnCommand({
    name: input.name,
    id: input.id,
    claudeBin,
    resume: input.resume,
    args: input.args,
  });

  const runner = input.projectRun ?? runProjectCommand;

  const res = await runner({
    target: input.projectTarget,
    cmd: command,
    detach: true,
    detachOwner: "cli",
    keepAlive: false,
    kind: input.resume ? "session-resume" : "session",
  });

  if (!res?.success) {
    return {
      success: false,
      command,
      message: res?.message ?? "failed to spawn session",
    };
  }

  const response = res as ProjectRunResponse;
  const data = response.data ?? response.result ?? {};
  return {
    success: true,
    command,
    logPath: data.log ?? data.logPath,
    jobId: data.jobId,
    pid: data.pid,
  };
}
