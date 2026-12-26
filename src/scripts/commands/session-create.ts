import { z } from "zod";
import type { CLICommand } from "modality-cli-kit";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLock } from "../../lib/file-lock";
import { defaultSessionName, sameProject } from "../../lib/session-create";
import { looksLikeAgentBin } from "../../lib/agent-command";
import { isSessionId } from "../../lib/session-id";
import type { ProjectInfo } from "../../lib/projects";
import { resolveProject } from "../../lib/project-run";
import { findExistingSession } from "../../lib/session-create-verify";
import { agentHelpFailure, runAgentHelp, spawnSession, type SpawnSessionInput, type SpawnSessionResult } from "../../lib/session-create-spawn";
import { resolveAgentBin } from "../../lib/agent-bin";
import {
  waitForSpawnedSession,
  type WaitForSpawnedSessionInput,
  type WaitForSpawnedSessionResult,
} from "../../lib/session-create-verify";
import { encodeProjectDir, readSessions } from "../../lib/sessions";

const SessionCreateArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .optional()
    .describe("Project workspace path, directory name, or unique path suffix; defaults to the current working directory"),
  project: z
    .string()
    .optional()
    .describe("Project workspace path, directory name, or unique path suffix (default: current working directory)"),
  name: z
    .string()
    .optional()
    .describe("Session name to create or reuse, or the id of an existing session in the project (default: <project>-<MMDD-HHmm>)"),
  id: z
    .string()
    .optional()
    .describe("Optional session id to reuse (must be a valid UUID)"),
  agentBin: z
    .string()
    .optional()
    .describe("Agent binary for this session only (no extra arguments); default: project config → GLOBAL_AGENT_BIN → use-code-cli config → which claude"),
  args: z
    .string()
    .optional()
    .describe("Extra arguments for the agent, appended to its command, e.g. \"James\" or \"--model opus\""),
  agentHelp: z
    .boolean()
    .optional()
    .describe("Print `<agent bin> --help` (run in a PTY) and exit, without creating a session"),
  timeout: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Timeout in milliseconds (default: 15000)"),
});

export type SessionCreateArgs = z.infer<typeof SessionCreateArgsSchema>;

export interface SessionCreateDeps {
  resolveProject?: typeof resolveProject;
  findExistingSession?: typeof findExistingSession;
  readSessions?: typeof readSessions;
  readProjects?: () => Promise<ProjectInfo[]>;
  uuid?: () => string;
  now?: () => Date;
  spawnSession?: (input: SpawnSessionInput) => Promise<SpawnSessionResult>;
  runAgentHelp?: typeof runAgentHelp;
  waitForSpawnedSession?: (
    input: WaitForSpawnedSessionInput,
  ) => Promise<WaitForSpawnedSessionResult>;
}

export interface SessionCreateData {
  statusCode?: number;
  created?: boolean;
  resumed?: boolean;
  sessionId?: string;
  name?: string;
  pid?: number;
  cwd?: string;
  online?: boolean;
  status?: string;
  logPath?: string;
  /** PTY job id exactly as the spawner returned it (`use-code-cli ps` lists it). */
  jobId?: string;
}

/**
 * The `- pty job <id> (pid <pid>)` suffix for a human message. Empty when the
 * spawner reported no job id: it is per-process state, so it is never derived
 * from a pid and a guessed sequence.
 */
function jobSegment(spawnRes: { jobId?: string; pid?: number }): string {
  if (!spawnRes.jobId) return "";
  const pid = spawnRes.pid !== undefined ? ` (pid ${spawnRes.pid})` : "";
  return ` - pty job ${spawnRes.jobId}${pid}`;
}

export interface SessionCreateResult {
  success: boolean;
  message: string;
  data: SessionCreateData;
}

function errorResult(message: string): SessionCreateResult {
  return { success: false, message, data: { statusCode: 400 } };
}

async function sessionCreate(
  args: SessionCreateArgs,
  deps: SessionCreateDeps = {},
): Promise<SessionCreateResult> {
  const requestedName = (args.name ?? "").trim();
  const agentBin = (args.agentBin ?? "").trim() || undefined;
  if (agentBin && !looksLikeAgentBin(agentBin)) {
    return errorResult(
      `--agent-bin must be the agent binary alone, without arguments: "${agentBin}". Put extra arguments in --args.`,
    );
  }
  const extraArgs = (args.args ?? "").trim() || undefined;

  if (args.agentHelp) {
    let bin = agentBin;
    if (!bin) {
      // Same project lookup as a create, so a name or path suffix finds its configured bin;
      // an unknown project still falls back to GLOBAL_AGENT_BIN / use-code-cli config / PATH.
      const target = args.project ?? args.target;
      const known = await (deps.resolveProject ?? resolveProject)(target, deps.readProjects ? { readProjects: deps.readProjects } : undefined);
      bin = resolveAgentBin(known.ok ? known.proj.dir : encodeProjectDir(target || process.cwd())).bin;
    }
    if (!bin) return errorResult("No agent found: pass --agent-bin, set GLOBAL_AGENT_BIN, or run `use-code-cli config set agentBin <path>`");
    const help = await (deps.runAgentHelp ?? runAgentHelp)({ bin });
    if (help.timedOut) {
      return { success: false, message: `\`${bin} --help\` did not finish in time.`, data: { statusCode: 504 } };
    }
    const failure = agentHelpFailure(bin, help);
    if (failure) return { success: false, message: `${failure}\n${help.output}`, data: { statusCode: 400 } };
    return { success: true, message: help.output, data: { statusCode: 200 } };
  }

  const id = args.id !== undefined ? args.id.trim() : undefined;
  if (args.id !== undefined && id === "") {
    return errorResult("--id must not be blank");
  }
  if (id !== undefined && !isSessionId(id)) {
    return errorResult("--id must be a valid UUID");
  }

  let timeout = 15000;
  if (args.timeout !== undefined) {
    const n = Number(args.timeout);
    if (!Number.isInteger(n) || n <= 0) {
      return errorResult("--timeout must be a positive integer (milliseconds)");
    }
    timeout = n;
  }
  const resolve = deps.resolveProject ?? resolveProject;
  const resolved = await resolve(args.project ?? args.target, deps.readProjects ? { readProjects: deps.readProjects } : undefined);
  if (!resolved.ok) {
    return {
      success: false,
      message: resolved.message,
      data: { statusCode: 404 },
    };
  }
  const proj = resolved.proj;
  // Blank names share one per-project lock and are derived inside it, so two
  // blank creates in the same minute cannot pick the same default name.
  let name = requestedName;
  const lockName = requestedName || "\0default-name";
  const lockKey = createHash("sha256").update(`${proj.dir}\0${lockName}`).digest("hex");
  const lockFile = join(tmpdir(), `use-code-cli-session-create-${lockKey}.lock`);

  try {
    return await withLock(lockFile, async () => {
      if (!name) {
        const now = (deps.now ?? (() => new Date()))();
        const all = await (deps.readSessions ?? readSessions)(true);
        const taken = all
          .filter((s) => sameProject(s, proj.cwd, proj.dir))
          .map((s) => String(s.name ?? ""));
        name = defaultSessionName(proj.cwd, now, taken);
      }
      const readForFind = deps.readSessions;
      const sessions = readForFind ? await readForFind(true) : undefined;
      const finder = deps.findExistingSession ?? findExistingSession;
      const spawner = deps.spawnSession ?? spawnSession;
      const verifier = deps.waitForSpawnedSession ?? waitForSpawnedSession;

      const resumeAndVerify = async (
        resumeName: string,
        sessionId: string,
      ): Promise<SessionCreateResult> => {
        const spawnRes = await spawner({
          projectTarget: proj.cwd,
          name: resumeName,
          id: sessionId,
          resume: true,
          ...(agentBin ? { agentBin } : {}),
          ...(extraArgs ? { args: extraArgs } : {}),
        });

        if (!spawnRes?.success) {
          return {
            success: false,
            message: spawnRes?.message ?? "Failed to resume session",
            data: { statusCode: 500, logPath: spawnRes?.logPath, ...(spawnRes?.jobId ? { jobId: spawnRes.jobId } : {}) },
          };
        }

        const resumeLogPath = spawnRes.logPath;
        const verified = await verifier({
          expectedId: sessionId,
          expectedName: resumeName,
          projectCwd: proj.cwd,
          projectDir: proj.dir,
          timeoutMs: timeout,
          logPath: resumeLogPath,
          readSessions: deps.readSessions,
        });

        if (!verified?.success) {
          return {
            success: false,
            message: verified?.message ?? "Failed to verify resumed session",
            data: { statusCode: 500, logPath: verified?.logPath ?? resumeLogPath, ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}) },
          };
        }

        const resumedSession = verified.session;
        if (!resumedSession || resumedSession.online !== true) {
          return {
            success: false,
            message: `Resumed session ${resumedSession?.sessionId ?? sessionId} did not become live`,
            data: {
              statusCode: 500,
              online: false,
              sessionId: resumedSession?.sessionId ?? sessionId,
              name: resumedSession?.name ?? resumeName,
              logPath: verified.logPath ?? resumeLogPath,
              ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}),
            },
          };
        }

        const resolvedName = resumedSession.name ?? resumeName;
        return {
          success: true,
          message: `Resumed session ${resumedSession.sessionId ?? sessionId} (${resolvedName})${jobSegment(spawnRes)}`,
          data: {
            created: false,
            resumed: true,
            sessionId: resumedSession.sessionId ?? sessionId,
            name: resolvedName,
            pid: resumedSession.pid,
            cwd: resumedSession.cwd,
            online: resumedSession.online,
            status: resumedSession.status,
            logPath: verified.logPath ?? resumeLogPath,
            ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}),
          },
        };
      };

      const found = await finder({
        projectCwd: proj.cwd,
        projectDir: proj.dir,
        name,
        id,
        sessions,
      });

      if (found.found) {
        const s = found.session!;
        const existingName = s.name ?? name;
        if (s.online === true) {
          return {
            success: true,
            message: `Found existing session ${s.sessionId} (${existingName})`,
            data: {
              created: false,
              resumed: false,
              sessionId: s.sessionId,
              name: existingName,
              pid: s.pid,
              cwd: s.cwd,
              online: s.online,
              status: s.status,
            },
          };
        }
        return resumeAndVerify(existingName, s.sessionId);
      }

      if (found.reason === "id-conflict") {
        return {
          success: false,
          message: `Session id ${id} not found, but name "${name}" already exists under a different session id in this project`,
          data: { statusCode: 409 },
        };
      }

      const newId = id ?? (deps.uuid ? deps.uuid() : crypto.randomUUID());
      const spawnRes = await spawner({
        projectTarget: proj.cwd,
        name,
        id: newId,
        ...(agentBin ? { agentBin } : {}),
        ...(extraArgs ? { args: extraArgs } : {}),
      });

      if (!spawnRes?.success) {
        return {
          success: false,
          message: spawnRes?.message ?? "Failed to spawn session",
          data: { statusCode: 500, logPath: spawnRes?.logPath, ...(spawnRes?.jobId ? { jobId: spawnRes.jobId } : {}) },
        };
      }

      const logPath = spawnRes.logPath;
      const verified = await verifier({
        expectedId: newId,
        expectedName: name,
        projectCwd: proj.cwd,
        projectDir: proj.dir,
        timeoutMs: timeout,
        logPath,
        readSessions: deps.readSessions,
      });

      if (!verified?.success) {
        return {
          success: false,
          message: verified?.message ?? "Failed to verify spawned session",
          data: { statusCode: 500, logPath: verified?.logPath ?? logPath, ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}) },
        };
      }

      const createdSession = verified.session;
      if (!createdSession) {
        return {
          success: false,
          message: verified.message ?? "Failed to verify spawned session",
          data: { statusCode: 500, logPath: verified.logPath ?? logPath, ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}) },
        };
      }
      if (createdSession.online !== true) {
        return {
          success: false,
          message: `Created session ${createdSession.sessionId} did not become live`,
          data: {
            statusCode: 500,
            online: false,
            sessionId: createdSession.sessionId,
            name: createdSession.name ?? name,
            logPath: verified.logPath ?? logPath,
            ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}),
          },
        };
      }

      const createdName = createdSession.name ?? name;
      return {
        success: true,
        message: `Created session ${createdSession.sessionId} (${createdName})${jobSegment(spawnRes)}`,
        data: {
          created: true,
          resumed: false,
          sessionId: createdSession.sessionId,
          name: createdName,
          pid: createdSession.pid,
          cwd: createdSession.cwd,
          online: createdSession.online,
          status: createdSession.status,
          logPath: verified.logPath ?? logPath,
          ...(spawnRes.jobId ? { jobId: spawnRes.jobId } : {}),
        },
      };
    });
  } catch (cause) {
    return {
      success: false,
      message: cause instanceof Error ? cause.message : String(cause),
      data: { statusCode: 409 },
    };
  }
}

export const sessionCreateCommand: CLICommand<SessionCreateDeps, SessionCreateArgs, SessionCreateResult> = {
  name: "session-create",
  description: "Create, reuse, or resume a session for a project",
  inputSchema: SessionCreateArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => sessionCreate(args as SessionCreateArgs),
  create: (deps) => (args) => sessionCreate(args as SessionCreateArgs, deps),
  examples: [
    "use-code-cli session-create --name my-session",
    "use-code-cli session-create /tmp --name my-session --id 123e4567-e89b-42d3-a456-426614174000",
  ],
};
