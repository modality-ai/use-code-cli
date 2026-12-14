import { fetchSessions } from "../../../../lib/live";
import type { PeerSummary } from "./project-sessions";

/**
 * Same-project session summaries for the chat page's switcher strip.
 *
 * Read by both producers of the strip's data, so the SSR seed and the stream
 * push agree field for field (no chips re-rendering on the first push):
 *  - the page's loadData, so chips are in the HTML and need no round trip;
 *  - /my/api/session/events, which keeps them fresh on the page's one stream.
 *
 * Summaries only: no transcripts, no entries. Membership is exact cwd
 * equality, matching sameProject() on the client.
 */
export async function projectPeers(
  cwd: string | null | undefined,
  listing?: Awaited<ReturnType<typeof fetchSessions>>,
): Promise<PeerSummary[]> {
  if (!cwd) return [];
  let list: Awaited<ReturnType<typeof fetchSessions>>;
  try {
    list = listing ?? (await fetchSessions());
  } catch {
    // The strip degrades to empty rather than failing the stream.
    return [];
  }
  return list
    .filter((s) => s.cwd === cwd)
    .map((s): PeerSummary => ({
      sessionId: s.sessionId,
      name: s.name,
      status: s.status,
      waitingFor: s.waitingFor,
      hero: s.hero,
      updatedAt: s.updatedAt,
      statusUpdatedAt: s.statusUpdatedAt,
      cwd: s.cwd,
      branch: s.branch,
      lastPrompt: s.lastPrompt,
      launchedBy: s.launchedBy,
    }));
}
