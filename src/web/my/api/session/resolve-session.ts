import { findSessionsFuzzy, readSessions, type SessionInfo } from "../../../../lib/sessions";
import { pickBestSession } from "../../session/[name]/session-data";

/**
 * The session-by-name resolution every /my/api/session route shares: the cheap
 * live-only read first, the full offline scan only when that matched nothing,
 * and pickBestSession to settle multiple hits.
 *
 * Fuzzy on purpose. A page URL carries the slug a session had when it was
 * opened and auto-titling renames it later, so a route reached from that page
 * has to match a stale slug exact resolution would miss. What comes back is the
 * handle to act on from there: a CLI command called afterwards is given the
 * resolved pid, never the name it was asked about, because the CLI resolves a
 * target exactly and would refuse - or worse, differently resolve - what was
 * matched loosely here.
 */

export interface ResolveSessionDeps {
  readSessions?: typeof readSessions;
  findSessionsFuzzy?: typeof findSessionsFuzzy;
  pickBestSession?: typeof pickBestSession;
  /** Breadcrumb sink; a route that wants the trail passes its own prefix. */
  log?: (line: string) => void;
}

export async function resolveSessionFuzzy(
  name: string,
  deps: ResolveSessionDeps = {},
): Promise<SessionInfo | null> {
  const read = deps.readSessions ?? readSessions;
  const find = deps.findSessionsFuzzy ?? findSessionsFuzzy;
  const pick = deps.pickBestSession ?? pickBestSession;
  const log = deps.log ?? (() => {});

  log(`resolveSession: name=${name} (live)`);
  let all = await read(false);
  let matches = find(all, name);
  if (matches.length === 0) {
    // The full scan costs ~1.8s, which is why it only runs when the live read
    // came back empty - and why it earns a breadcrumb of its own.
    log("resolveSession: no live match, retrying all sessions");
    all = await read(true);
    matches = find(all, name);
  }
  const resolved = matches.length === 0 ? null : (pick(matches) ?? null);
  log(
    `resolveSession: resolved=${
      resolved
        ? `${resolved.name ?? resolved.sessionId} pid=${resolved.pid} online=${resolved.online} status=${resolved.status}`
        : "null"
    }`,
  );
  return resolved;
}
