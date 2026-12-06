import { resolveProjectAgentBin } from "./agent-bin";
import { runProjectCommand, type ProjectRunArgs } from "./project-run";
import { encodeProjectDir } from "./sessions";

interface BuildSpawnCommandInput {
  name: string;
  id: string;
  claudeBin: string;
  resume?: boolean;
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
  which?: (bin: string) => string | null;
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

export function buildSpawnCommand(input: BuildSpawnCommandInput): string {
  const quote = (value: string): string =>
    "'" + String(value).replace(/'/g, "'\\''") + "'";
  const bin = String(input.claudeBin);
  // Bash skips alias/function expansion for a quoted command word; keep safe command words bare.
  const commandWord = SAFE_COMMAND_WORD_RE.test(bin) ? bin : quote(input.claudeBin);
  const sessionIdFlag = input.resume ? "" : ` --session-id ${quote(input.id)}`;
  const resumeFlag = input.resume ? ` --resume ${quote(input.id)}` : "";
  // No --bg: the session must run in the foreground PTY so the job stays live
  // (visible in `ps`, attachable, and linked to its session pid).
  return `${commandWord} --name ${quote(input.name)}${sessionIdFlag}${resumeFlag}`;
}

export async function spawnSession(input: SpawnSessionInput): Promise<SpawnSessionResult> {
  const which = input.which ?? ((bin: string) => Bun.which(bin) ?? null);
  const claudeBin = resolveProjectAgentBin(encodeProjectDir(input.projectTarget), which);
  if (!claudeBin) {
    return { success: false, message: "claude binary not found on PATH" };
  }

  const command = buildSpawnCommand({
    name: input.name,
    id: input.id,
    claudeBin,
    resume: input.resume,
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
