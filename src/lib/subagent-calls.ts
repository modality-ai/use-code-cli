import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** A transcript line of a subagent, as far as it is read here. */
interface SubagentRecord {
  message?: { content?: string | ({ type?: string; id?: string; tool_use_id?: string; input?: { command?: string } } | null)[] };
  toolUseResult?: { backgroundTaskId?: string } | string | null;
}

/**
 * Whether one of the subagents of these sessions fits, of those that wrote since
 * `since`. `sessions`: their folders, next to their transcripts. One that
 * cannot be read fits.
 */
function some(sessions: string[], since: number, fits: (path: string, born: number) => boolean): boolean {
  return sessions.some((session) => {
    let names: string[];
    try {
      names = readdirSync(join(session, "subagents"), { recursive: true, encoding: "utf8" });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ENOENT";
    }
    return names.some((name) => {
      if (!name.endsWith(".jsonl")) return false;
      const path = join(session, "subagents", name);
      try {
        const { mtimeMs, birthtimeMs } = statSync(path);
        return mtimeMs >= since && fits(path, birthtimeMs);
      } catch {
        return true;
      }
    });
  });
}

/**
 * Whether a subagent of these sessions may run exactly this command now: its
 * process looks like one of the session's own. Reads all of their transcripts,
 * so only for a Stop.
 */
export const subagentMayRun = (command: string, sessions: string[], since: number): boolean =>
  some(sessions, since, (path) => hasOpenCall(readFileSync(path, "utf8"), command));

/** Whether there was a subagent at the time `at`: its transcript begins before its first command. */
export const subagentSince = (sessions: string[], since: number, at: number): boolean => some(sessions, since, (_, born) => born <= at);

function hasOpenCall(transcript: string, command: string): boolean {
  const open = new Set<string | undefined>();
  for (const line of transcript.split("\n")) {
    if (!/"tool_use"|"tool_result"/.test(line) || line.startsWith('{"type":"api-request')) continue;
    let record: SubagentRecord;
    try {
      record = JSON.parse(line) as SubagentRecord;
    } catch {
      continue;
    }
    const { toolUseResult: result, message } = record;
    // Moved to the background, it goes on after its result.
    const goesOn = typeof result === "object" && !!result?.backgroundTaskId;
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === "tool_use" && block.input?.command === command) open.add(block.id);
      else if (block?.type === "tool_result" && !goesOn) open.delete(block.tool_use_id);
    }
  }
  return open.size > 0;
}
