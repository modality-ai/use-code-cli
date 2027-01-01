import { z } from "zod";
import { classifyWaiting, needsYou, waitingSummary } from "../../lib/needs-you/waiting-text";
import { dismissAskedQuestion, readAskedQuestion } from "../../lib/needs-you/asks-user";
import type { CLICommand } from "modality-cli-kit";
import { formatTime, oneLine, plural } from "../../lib/output/format";
import { resolveOneSession } from "../../lib/session-candidates";
import {
  appendSessionTitle,
  findSessions,
  moveTranscript,
  namesFile,
  readCronJobs,
  readMonitors,
  type SessionMonitor,
  readSessions,
  readTranscriptModel,
  deleteSession,
  duplicateSession,
  readTranscriptMeta,
  sessionLabel as label,
  setSessionName,
  transcriptPath,
  transcriptProjectCwd,
  type SessionCron,
  type SessionInfo,
} from "../../lib/sessions";
import { deliver, liveSessions } from "../../lib/peer";
import { countShells, followShell, listShells, showShell, stopOne } from "../../lib/session-shells";
import { getProjectRunStreamMode } from "../../lib/project-run-stream-mode";
import { findPtyLaunch, type PtyLaunchMatch } from "../../lib/session-pty-id";
import { resolvePath } from "../../lib/state-paths";

type ForkResult = Awaited<ReturnType<typeof duplicateSession>>;

const SessionArgsSchema = z.object({
  target: z
    .string()
    .min(1)
    .describe("Session name, pid, or sessionId (a unique name prefix also works)"),
  rename: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Rename the target session to this name — pinned durably, wins over the derived name",
    ),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("Move the session's transcript into the project directory for this cwd"),
  stop: z
    .boolean()
    .optional()
    .default(false)
    .describe("Kill the target session's process (online sessions only)"),
  delete: z
    .boolean()
    .optional()
    .default(false)
    .describe("Delete the session's transcript and pinned name (offline sessions only unless --force)"),
  "delete-all": z
    .boolean()
    .optional()
    .default(false)
    .describe("Delete every session matching the target (implies --delete). Without it, an ambiguous target is refused"),
  "only-latest": z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Delete every session matching the target except the most recently updated match in each project (workspace); sessions in different projects never affect each other. With a full sessionId target, that session is kept and its same-name runs in the same project are deleted. Online or offline; implies --delete-all",
    ),
  "stop-all-monitor": z
    .boolean()
    .optional()
    .default(false)
    .describe("Ask the owning session to stop all of its background monitors via TaskStop (session-only; requires it online)"),
  "shell-list": z
    .boolean()
    .optional()
    .default(false)
    .describe("List the shell commands the session runs now, with their ids"),
  "shell-id": z
    .string()
    .min(1)
    .optional()
    .describe("Show one of its shells and the last 100 lines of its output, once; also up to 10 minutes after it ended. Takes the id from --shell-list"),
  follow: z
    .boolean()
    .optional()
    .default(false)
    .describe("With --shell-id: print its output live until the command ends. Ctrl+C ends only the printing"),
  "shell-stop": z
    .string()
    .min(1)
    .optional()
    .describe("Stop one of its shell commands at once, normal or background: 5 seconds to end by itself, then it is forced. The session keeps running. Takes the id from --shell-list"),
  "un-needs-you": z
    .boolean()
    .optional()
    .default(false)
    .describe("Mark the question its last reply ended on as needing no reply, so the session no longer shows as needing you. Its next question shows again. A session that waits in its terminal cannot be marked"),
  force: z
    .boolean()
    .optional()
    .default(false)
    .describe("Allow deleting an online session's transcript (implies --delete)"),
  duplicate: z
    .boolean()
    .optional()
    .default(false)
    .describe("Fork the session's transcript (and pinned name) into a new session"),
  detail: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Also list other sessions with the same name in the same workspace (e.g. stale offline runs). Scans every transcript, so it is off by default",
    ),
});

export type SessionArgs = z.infer<typeof SessionArgsSchema>;

export interface SessionDeps {
  readSessions?: (all: boolean) => Promise<SessionInfo[]>;
  killSession?: (pid: number, signal: NodeJS.Signals | 0) => void;
  forkSession?: (s: SessionInfo) => Promise<ForkResult>;
  findPtyLaunch?: typeof findPtyLaunch;
}

async function unNeedsYou(s: SessionInfo) {
  if (s.online && s.status === "waiting") {
    return { success: false, message: `Session ${label(s)} is waiting in its terminal; answer it there. Nothing was done.` };
  }
  const question = s.online && s.status === "idle" ? await dismissAskedQuestion(await transcriptPath(s)) : null;
  if (!question) return { success: true, message: `Session ${label(s)} does not need you.`, data: { sessionId: s.sessionId, dismissed: null } };
  return {
    success: true,
    message: `Session ${label(s)} no longer needs you: "${oneLine(question, 100)}" is marked as needing no reply.`,
    data: { sessionId: s.sessionId, dismissed: question },
  };
}

function ago(ms?: number): string {
  if (!ms) return "";
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function row(label: string, value: string | undefined): string {
  return `  ${label.padEnd(11)} ${value && value.trim() !== "" ? value : "—"}`;
}

/**
 * The cron block: a summary row, then one entry per job. A job's human
 * schedule is only shown when it adds something the expression does not.
 */
function cronLines(crons: SessionCron[], online: boolean): string[] {
  if (crons.length === 0) return [row("cron", "none")];

  const note = online ? "session-only" : "last known · session-only jobs ended";
  const lines = [row("cron", `${plural(crons.length, "job")} · ${note}`)];
  for (const c of crons) {
    const schedule =
      c.schedule && c.schedule !== c.cron
        ? `cron="${c.cron}"  schedule="${c.schedule}"`
        : `cron="${c.cron}"`;
    lines.push(`    ${c.id}  ${schedule}`);
    lines.push(`      "${oneLine(c.prompt, 100)}"`);
  }
  return lines;
}

function monitorLines(monitors: SessionMonitor[], online: boolean): string[] {
  if (monitors.length === 0) return [row("monitor", "none")];

  const note = online ? "session-only" : "last known · session-only monitors ended";
  const lines = [row("monitor", `${monitors.length} running · ${note}`)];
  for (const m of monitors) {
    lines.push(`    ${m.id}  ${m.description ?? ""}`.trimEnd());
  }
  return lines;
}

function howToTalk(name: string): string {
  return ["💡 Talk to this session:", `  use-code-cli talk ${name} "your message"`].join("\n");
}

/** Rename one resolved session, refusing a name another session already holds. */
async function performSessionUpdate(
  s: SessionInfo,
  newName: string | undefined,
  newCwd: string | undefined,
  readSessionsFn: (all: boolean) => Promise<SessionInfo[]>,
) {
  const lines: string[] = [];

  if (newName !== undefined) {
    const taken = (await readSessionsFn(true)).find(
      (o) => o.sessionId !== s.sessionId && (o.name ?? "") === newName,
    );
    if (taken) {
      return {
        success: false,
        message: `"${newName}" is already taken by session ${taken.sessionId}. Pick another name.`,
      };
    }
    const from = label(s);
    await setSessionName(s.sessionId, newName);
    await appendSessionTitle(s, newName);
    const renamed =
      from === newName
        ? `Session is already named "${newName}" — pinned as its permanent name.`
        : `Renamed session "${from}" → "${newName}"`;
    lines.push(renamed);
    lines.push(`Pinned via ${namesFile()}; it survives session exit and wins over the derived name.`);
  }

  if (newCwd !== undefined) {
    const moved = await moveTranscript(s, newCwd);
    if (moved) {
      lines.push(`Moved transcript → ${moved}`);
    } else {
      lines.push(`No transcript found for this session; nothing to move.`);
    }
  }

  const resumeDir = newCwd !== undefined ? newCwd : await transcriptProjectCwd(s);
  const resumeName = newName ?? label(s);
  lines.push(`Resume in Claude Code: cd ${resumeDir} && claude --resume ${resumeName}`);
  lines.push(
    ` (Claude Code searches the current project by default; from another directory, run the cd above, or press Ctrl+A in the picker to search all projects.)`,
  );

  return {
    success: true,
    message: lines.join("\n"),
    data: { sessionId: s.sessionId, from: label(s), to: newName, cwd: newCwd },
  };
}

/**
 * The most recently updated session. Ties break on the larger sessionId so
 * the same set of sessions always keeps the same one.
 */
function latestSession(sessions: SessionInfo[]): SessionInfo | undefined {
  let latest: SessionInfo | undefined;
  for (const s of sessions) {
    if (!latest) {
      latest = s;
      continue;
    }
    const a = s.updatedAt ?? 0;
    const b = latest.updatedAt ?? 0;
    if (a > b || (a === b && s.sessionId > latest.sessionId)) latest = s;
  }
  return latest;
}

/**
 * Every session that duplicates `s`: the same name in the same workspace.
 * Claude Code keeps one transcript per run under a shared name, so a full
 * sessionId target would otherwise match only itself and clean nothing.
 */
function duplicateGroup(s: SessionInfo, all: SessionInfo[]): SessionInfo[] {
  if (s.name === undefined) return [s];
  return all.filter((o) => o.name === s.name && o.cwd === s.cwd);
}

/** One project's share of an --only-latest run: `kept` survives, the rest are deleted. */
interface KeepGroup {
  sessions: SessionInfo[];
  kept: SessionInfo;
}

/**
 * --only-latest's groups: one per project (cwd), each keeping its newest
 * session. A same-name session in another project is a different
 * conversation, so a keep rule never reaches across projects.
 */
function latestPerProject(matches: SessionInfo[]): KeepGroup[] {
  const byCwd = new Map<string, SessionInfo[]>();
  for (const s of matches) byCwd.set(s.cwd, [...(byCwd.get(s.cwd) ?? []), s]);
  return [...byCwd.values()].map((sessions) => ({ sessions, kept: latestSession(sessions)! }));
}

/**
 * Delete every matching session (--delete-all); refuses online ones unless
 * forced. With `groups` (--only-latest), each group's `kept` session is chosen
 * before the loop, across online and offline sessions alike, and never deleted.
 * When several projects are involved every line names its project.
 */
async function deleteMatchingSessions(matches: SessionInfo[], force: boolean, groups?: KeepGroup[]) {
  const deleted: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const lines: string[] = [];
  const keptSet = new Set(groups?.map((g) => g.kept));
  const multiProject = (groups?.length ?? 0) > 1;
  const where = (s: SessionInfo) => (multiProject ? ` in ${s.cwd}` : "");

  for (const { sessions, kept } of groups ?? []) {
    const updated = kept.updatedAt ? formatTime(kept.updatedAt) : "unknown";
    const newest = kept === latestSession(sessions);
    lines.push(`Kept${newest ? " latest" : ""}${where(kept)}: ${label(kept)} (${kept.sessionId}, updated ${updated}).`);
  }

  for (const s of matches) {
    if (keptSet.has(s)) continue;
    if (s.online && !force) {
      skipped.push({ name: `${label(s)}${where(s)}`, reason: `still active (pid ${s.pid})` });
      continue;
    }
    const { transcriptRemoved } = await deleteSession(s);
    deleted.push(s.sessionId);
    lines.push(
      `Deleted ${label(s)} (${s.sessionId})${where(s)}${transcriptRemoved ? "" : " — no transcript found"}.`,
    );
  }

  if (skipped.length > 0) {
    lines.push(
      `${plural(skipped.length, "session")} still active and skipped (pass --force to delete anyway):`,
    );
    for (const k of skipped) lines.push(`  ${k.name} — ${k.reason}`);
  }
  if (deleted.length > 0) {
    lines.push("Pinned names cleared from the registry (if present).");
  } else if (skipped.length === 0) {
    lines.push(groups ? "No other session matches; nothing deleted." : "Nothing to delete.");
  }

  const keptData = groups?.map(({ kept }) => ({ sessionId: kept.sessionId, name: label(kept), cwd: kept.cwd })) ?? null;
  return {
    success: deleted.length > 0 || skipped.length === 0,
    message: lines.join("\n"),
    data: { deleted, skipped, kept: keptData },
  };
}

async function session(args: SessionArgs, deps?: SessionDeps) {
  const readSessionsFn = deps?.readSessions ?? readSessions;
  const killFn = deps?.killSession ?? ((pid: number, signal: NodeJS.Signals | 0) => process.kill(pid, signal));
  const onlyLatest = args["only-latest"];

  // REASON: Each of these flags must be used alone, so that a mix-up never ends a session or the wrong command.
  const soloFlags = [args["shell-list"] && "--shell-list", args["shell-id"] !== undefined && "--shell-id", args["shell-stop"] !== undefined && "--shell-stop", args["un-needs-you"] && "--un-needs-you"].filter(Boolean);
  if (soloFlags.length > 0) {
    const others = (["stop", "delete", "delete-all", "only-latest", "stop-all-monitor", "force", "duplicate", "rename", "cwd"] as const).filter((k) => args[k]).map((k) => `--${k}`);
    const used = [...soloFlags, ...others];
    if (used.length > 1) return { success: false, message: `Use only one of these at a time: ${used.join(", ")}. Nothing was done.` };
  }
  if (args.follow && args["shell-id"] === undefined) return { success: false, message: "--follow needs --shell-id <id>. Nothing was done." };
  const deleteAll = args["delete-all"] || onlyLatest;

  // Delete-everything mode: match against online and offline sessions together,
  // so an offline match is not missed (or wrongly kept) because a live one matched.
  // Checked before the ambiguity guard because matching many is the point.
  if (deleteAll) {
    const all = await readSessionsFn(true);
    const matches = findSessions(all, args.target);
    if (matches.length === 0) {
      return {
        success: false,
        message: `No session matches "${args.target}". Try: use-code-cli sessions --all`,
      };
    }
    if (!onlyLatest) return deleteMatchingSessions(matches, args.force);
    // A target naming one session (a full sessionId) keeps that session and
    // cleans its same-project runs; any other target keeps the newest match
    // in each project.
    if (matches.length === 1 && matches[0]) {
      const kept = matches[0];
      const sessions = duplicateGroup(kept, all);
      return deleteMatchingSessions(sessions, args.force, [{ sessions, kept }]);
    }
    return deleteMatchingSessions(matches, args.force, latestPerProject(matches));
  }

  const resolved = await resolveOneSession(args.target, readSessionsFn, { label });
  if ("error" in resolved) return { success: false, message: resolved.error };
  const s = resolved.session;
  if (args["shell-list"]) return listShells(s);
  if (args["shell-id"] !== undefined && args.follow) return followShell(s, args["shell-id"], getProjectRunStreamMode());
  if (args["shell-id"] !== undefined) return showShell(s, args["shell-id"]);
  if (args["shell-stop"] !== undefined) return stopOne(s, args["shell-stop"]);
  if (args["un-needs-you"]) return unNeedsYou(s);

  // When the session runs inside one of our PTY jobs, report that job's
  // process id too, so a session can be traced to `use-code-cli ps`.
  const ptyLaunch: PtyLaunchMatch | undefined = s.online
    ? await (deps?.findPtyLaunch ?? findPtyLaunch)(s.pid)
    : undefined;
  // With --detail, surface any other session sharing this exact name in the
  // same workspace (e.g. a stale offline transcript) below the usual output.
  // Same name in another project is a different conversation, not a duplicate.
  // Opt-in: finding them means reading every transcript (~2s on a large history).
  const duplicateIds =
    !args.detail || s.name === undefined
      ? []
      : (await readSessionsFn(true))
          .filter((o) => o.sessionId !== s.sessionId && o.name === s.name && o.cwd === s.cwd)
          .map((o) => o.sessionId);

  if (args["stop-all-monitor"]) {
    if (!s.online) {
      return {
        success: false,
        message: `Session ${label(s)} is offline; monitors are session-only. Start it and run TaskStop inside it.`,
      };
    }
    const monitors = await readMonitors(s);
    if (monitors.length === 0) {
      return { success: true, message: `Session ${label(s)} has no active monitors.` };
    }
    const live = await liveSessions();
    const session = live.find((x) => x.sessionId === s.sessionId);
    if (!session) {
      return {
        success: false,
        message: `Session ${label(s)} is not reachable for messaging. Run TaskStop({task_id: "..."}) inside it for: ${monitors.map((m) => m.id).join(", ")}.`,
      };
    }
    const ids = monitors.map((m) => m.id);
    try {
      await deliver(
        session,
        `Please stop all background monitors by calling TaskStop for each: ${ids
          .map((id) => `${id}`)
          .join(", ")}. (Monitors: ${monitors.map((m) => `${m.id} ("${m.description ?? ""}")`).join("; ")})`,
      );
      return {
        success: true,
        message: `Asked session ${label(s)} to stop ${monitors.length} monitor${monitors.length === 1 ? "" : "s"}: ${ids.join(", ")}.`,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        message: `Could not message session ${label(s)}: ${reason}. Run TaskStop inside it for: ${ids.join(", ")}.`,
      };
    }
  }

  if (args.delete || args.force) {
    if (s.online && !args.force) {
      return {
        success: false,
        message: `Session ${label(s)} is still active (pid ${s.pid}); pass --force to delete its transcript anyway, or stop it first with --stop.`,
      };
    }
    const { transcriptRemoved } = await deleteSession(s);
    const lines = [`Deleted session ${label(s)} (${s.sessionId}).`];
    lines.push(transcriptRemoved ? "Transcript removed." : "No transcript found; nothing to remove.");
    lines.push("Pinned name cleared from the registry (if present).");
    return { success: true, message: lines.join("\n"), data: { sessionId: s.sessionId, deleted: true } };
  }

  // Duplicate mode: fork the session's transcript (and pinned name) into a new session.
  if (args.duplicate) {
    const dup = await (deps?.forkSession ?? duplicateSession)(s);
    const resumeDir = await transcriptProjectCwd(s);
    const name = dup.pinnedName ?? label(s);
    const lines = [`Duplicated session ${label(s)} → ${dup.newSessionId}`];
    if (dup.transcriptPath) lines.push(`Transcript: ${dup.transcriptPath}`);
    lines.push(`Pinned name: ${name}`);
    lines.push(`Resume in Claude Code: cd ${resumeDir ?? s.cwd} && claude --resume ${name}`);
    lines.push(
      ` (Claude Code searches the current project by default; from another directory, run the cd above.)`,
    );
    return {
      success: true,
      message: lines.join("\n"),
      data: {
        originalSessionId: s.sessionId,
        newSessionId: dup.newSessionId,
        transcriptPath: dup.transcriptPath ?? null,
        pinnedName: name,
      },
    };
  }

  // Stop mode: kill the session's process.
  if (args.stop) {
    if (!s.online) {
      return {
        success: false,
        message: `Session ${label(s)} is offline; cannot stop it. (Only active sessions can be stopped.)`,
      };
    }
    try {
      // Wake a stopped (SIGSTOP'd) process so the terminate signal is delivered.
      try { killFn(s.pid, "SIGCONT"); } catch { /* ignore */ }
      let termErr: string | undefined;
      try {
        killFn(s.pid, "SIGTERM");
      } catch (err) {
        // EPERM etc. — the signal never landed; report it instead of faking success.
        termErr = err instanceof Error ? err.message : String(err);
      }
      if (termErr !== undefined) {
        return {
          success: false,
          message: `Could not stop session ${label(s)} (pid ${s.pid}): ${termErr}.`,
        };
      }
      // Give it a moment to exit gracefully; escalate to SIGKILL if needed.
      for (let i = 0; i < 10; i++) {
        try { killFn(s.pid, 0); } catch { break; }
        Bun.sleepSync(50);
      }
      try { killFn(s.pid, "SIGKILL"); } catch { /* ignore */ }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        message: `Could not stop session ${label(s)} (pid ${s.pid}): ${reason}.`,
      };
    }
    return {
      success: true,
      message: `Killed session ${label(s)} (pid ${s.pid}).`,
      data: { sessionId: s.sessionId, pid: s.pid, name: label(s) },
    };
  }

  if (args.rename !== undefined || args.cwd !== undefined) {
    return performSessionUpdate(s, args.rename, args.cwd === undefined ? undefined : resolvePath(args.cwd), readSessionsFn);
  }
  const rawFile = await transcriptPath(s);
  // Fast path for offline sessions: skip transcript metadata/cron/monitor reads
  // (only transcriptPath + basic fields are needed by the web status path).
  const meta = s.online ? await readTranscriptMeta(s) : { branch: undefined, hero: undefined, lastPrompt: undefined };
  // Same source as `model <target>`: the newest assistant turn in the transcript.
  const model = await readTranscriptModel(s);
  const crons = s.online ? await readCronJobs(s) : [];
  const monitors = s.online ? await readMonitors(s) : [];
  const shells = s.online ? await countShells(s) : 0;
  const name = label(s);

  // Same wording as the web UI: one classifier for every surface.
  // An idle session whose last reply asked the user something needs them too.
  const asksUser = s.online && s.status === "idle" ? await readAskedQuestion(rawFile) : null;
  const waiting =
    needsYou({ status: s.status, asksUser })
      ? classifyWaiting({ status: s.status, waitingFor: s.waitingFor, statusUpdatedAt: s.statusUpdatedAt, updatedAt: s.updatedAt, now: Date.now(), asksUser })
      : null;
  const state = s.online ? `${s.status ?? "unknown"}${waiting ? " — " + waitingSummary(waiting) : ""} · active` : "offline";
  const lines = [
    name,
    row("state", state),
    ...(s.online
      ? [row("pid", `${s.pid}${ptyLaunch ? ` (pty job ${ptyLaunch.jobId ?? ptyLaunch.pid})` : ""}`)]
      : []),
    row("name", name),
    ...(s.nameSource === "user" ? [row("name source", "user (--rename)")] : []),
    row("sessionId", s.sessionId),
    row("workspace", s.cwd),
    row("branch", meta.branch),
    row("hero", meta.hero),
    row("model", model),
    row("last prompt", meta.lastPrompt ? `"${oneLine(meta.lastPrompt, 100)}"` : undefined),
    row("transcript", rawFile),
    row("version", s.version),
    row("started", s.startedAt ? `${formatTime(s.startedAt)} (${ago(s.startedAt)})` : undefined),
    row("updated", s.updatedAt ? `${formatTime(s.updatedAt)} (${ago(s.updatedAt)})` : undefined),
    ...cronLines(crons, s.online),
    ...monitorLines(monitors, s.online),
    row("shells", shells === null ? undefined : shells === 0 ? "none" : `${shells} running · see --shell-list`),
    "",
    s.online
      ? howToTalk(name)
      : `This session is offline — start it in ${s.cwd} before talking to it.`,
    ...(duplicateIds.length > 0
      ? ["", "Matching session ids:", ...duplicateIds.map((id) => `  ${id}`)]
      : []),
  ];

  return {
    success: true,
    message: lines.join("\n"),
    data: {
      name: s.name ?? null,
      online: s.online,
      status: s.status ?? null,
      waitingFor: s.waitingFor ?? null,
      asksUser,
      waitingLabel: waiting?.label ?? null,
      waitingKind: waiting?.kind ?? null,
      waitingStale: waiting?.stale ?? false,
      stopped: s.stopped ?? false,
      pid: s.pid,
      // The PTY job hosting this session, when there is one: its pid is the
      // shell `use-code-cli ps` lists (the session pid is a descendant).
      pty: ptyLaunch
        ? { pid: ptyLaunch.pid, jobId: ptyLaunch.jobId ?? null }
        : null,
      sessionId: s.sessionId,
      transcriptPath: rawFile ?? null,
      cwd: s.cwd,
      branch: meta.branch ?? null,
      hero: meta.hero ?? null,
      model: model ?? null,
      lastPrompt: meta.lastPrompt ?? null,
      version: s.version ?? null,
      startedAt: s.startedAt ? new Date(s.startedAt).toISOString() : null,
      updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : null,
      // A command an agent can run verbatim; offline sessions cannot be talked
      // to until they start again, so the text output withholds it too.
      talk: s.online
        ? { target: name, command: `use-code-cli talk ${name} "your message"` }
        : null,
      // null = not checked (no --detail), so [] always means "none found".
      duplicateSessionIds: args.detail ? duplicateIds : null,
      crons: crons.map((c) => ({
        id: c.id,
        cron: c.cron,
        schedule: c.schedule ?? null,
        recurring: c.recurring,
        prompt: c.prompt,
        createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
      })),
      // How many run now; null = not known.
      shells,
      monitors: monitors.map((m) => ({
        id: m.id,
        description: m.description ?? null,
        timeoutMs: m.timeoutMs ?? null,
        createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : null,
      })),
    },
  };
}

export const sessionCommand: CLICommand<SessionDeps, SessionArgs, any> = {
  name: "session",
  description: "Show one session's workspace, hero, cron jobs, and how to talk to it; --detail also lists same-name sessions in the same workspace (slow: scans every transcript); --stop kills the session; --shell-list, --shell-id and --shell-stop list, show and stop the shell commands it runs; --un-needs-you marks its last question as needing no reply; --delete removes its transcript, --delete-all deletes every session matching the target, and --only-latest deletes every match except the most recently updated one in each project (or the named session itself when the target is a full sessionId). To message a peer by hero name, use talk-hero directly — no session lookup needed first.",
  inputSchema: SessionArgsSchema,
  positionalKeys: ["target"],
  execute: (args) => session(args as SessionArgs),
  create: (deps) => (args) => session(args as SessionArgs, deps),
  examples: [
    "use-code-cli session 12345 --json",
    "use-code-cli session po-my-project --detail",
    "use-code-cli session design-tool-05 --rename fix-auth",
    "use-code-cli session po-my-project --cwd /home/user/workspace/my-project",
    "use-code-cli session design-tool-05 --stop",
    "use-code-cli session design-tool-05 --shell-list",
    "use-code-cli session design-tool-05 --shell-id b7ounp5qf",
    "use-code-cli session design-tool-05 --shell-stop b7ounp5qf",
    "use-code-cli session design-tool-05 --un-needs-you",
    "use-code-cli session po-mcp-qdrant --delete",
    "use-code-cli session po-mcp-qdrant --delete-all",
    "use-code-cli session po-mcp-qdrant --only-latest",
  ],
};
