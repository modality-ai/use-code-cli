import { NO_AGENT_MESSAGE, resolveAgentBin } from "./agent-bin";
import { whichBinary, type Which } from "./whichBin";
import { runProjectCommand, type ProjectRunArgs } from "./project-run";
import { encodeProjectDir } from "./sessions";
import { spawnPty, type PtyProc } from "./pty";
import { unquoteAgentBin } from "./agent-command";
import { shellQuote } from "./shell-quote";
import { resolvePath } from "./state-paths";

interface BuildSpawnCommandInput {
  name: string;
  id: string;
  claudeBin: string;
  resume?: boolean;
  /** INFO: Extra command-line words, e.g. `James --model opus`, appended last. */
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
  /** INFO: Agent binary for this session only; default: project config → use-code-cli config → which claude. */
  agentBin?: string;
  /** INFO: Extra command-line words for the agent, e.g. `James` (a prompt) or `--model opus`. */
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

/**
 * REASON: The bin may arrive quoted when its path has spaces, and shellCommandWord adds its own quotes.
 * A bin without a slash is a command name, so it stays bare for the shell to find on PATH.
 */
function agentExecutable(bin: string, cwd: string): string {
  const executable = unquoteAgentBin(bin);
  return executable.includes("/") ? resolvePath(cwd, executable) : executable;
}

function shellCommandWord(bin: string): string {
  // REASON: Bash skips alias expansion for a quoted command word, so a safe word stays bare.
  return SAFE_COMMAND_WORD_RE.test(bin) ? bin : shellQuote(bin);
}

export function buildSpawnCommand(input: BuildSpawnCommandInput): string {
  const commandWord = shellCommandWord(String(input.claudeBin));
  const sessionIdFlag = input.resume ? "" : ` --session-id ${shellQuote(String(input.id))}`;
  const resumeFlag = input.resume ? ` --resume ${shellQuote(String(input.id))}` : "";
  // REASON: The managed flags come first so that args can override them; claude takes the last value it sees.
  const extraArgs = String(input.args ?? "").trim();
  // REASON: The command has no --bg because the session must run in the foreground PTY, so that its job
  // stays live: visible in `ps`, attachable, and linked to the session pid.
  return `${commandWord} --name ${shellQuote(String(input.name))}${sessionIdFlag}${resumeFlag}${extraArgs ? ` ${extraArgs}` : ""}`;
}

interface RunAgentHelpInput {
  /** INFO: Agent binary; it may be quoted when its path contains spaces. */
  bin: string;
  cwd?: string;
  timeoutMs?: number;
  spawnImpl?: typeof spawnPty;
  /** REASON: Tests inject this because the pid of a fake proc is not a real process group. */
  killImpl?: (proc: PtyProc) => void;
}

export interface RunAgentHelpResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

const HELP_TIMEOUT_MS = 5000;
const HELP_MAX_OUTPUT = 20000;

/** REASON: The whole process group is killed so that a child forked by the help run dies too. */
function killProcessGroup(proc: PtyProc): void {
  try { process.kill(-proc.pid, "SIGKILL"); } catch {
    try { proc.kill(); } catch { /* REASON: A failed kill means the process has already exited. */ }
  }
}

/**
 * REASON: `<bin> --help` runs in a PTY because many CLIs print their full help only when stdout is a terminal.
 * No job is registered, so this one-shot read never appears in `use-code-cli ps`.
 */
export async function runAgentHelp(input: RunAgentHelpInput): Promise<RunAgentHelpResult> {
  const cwd = input.cwd || process.cwd();
  const executable = agentExecutable(input.bin, cwd);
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
    // REASON: The wait is bounded so that a child that ignores the kill cannot hold the request open.
    await Promise.race([proc.exited.catch(() => undefined), Bun.sleep(1000)]);
  }

  const output = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString().slice(0, HELP_MAX_OUTPUT);
  return { code: timedOut ? null : (proc.exitCode ?? null), output, timedOut };
}

/**
 * INFO: Shell exit codes 127 (not found) and 126 (not executable) mean the bin never ran,
 * so the captured output is the shell's error and not the agent's help.
 */
export function agentHelpFailure(bin: string, result: RunAgentHelpResult): string | null {
  if (result.code === 127) return `\`${bin}\` was not found (exit 127).`;
  if (result.code === 126) return `\`${bin}\` is not executable (exit 126).`;
  return null;
}

export async function spawnSession(input: SpawnSessionInput): Promise<SpawnSessionResult> {
  const which = input.which ?? whichBinary;
  const claudeBin = agentExecutable(
    input.agentBin?.trim() || resolveAgentBin(encodeProjectDir(input.projectTarget), which).bin,
    input.projectTarget,
  );
  if (!claudeBin) {
    return { success: false, message: NO_AGENT_MESSAGE };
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
