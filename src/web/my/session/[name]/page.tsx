import SessionView from "./SessionView.client";
import { sessionTitle } from "./project-sessions";
import { fetchSessionData, SessionData, SSR_TAIL_ENTRIES } from "./session-data";

export interface SessionPageProps {
  name?: string;
  initial?: SessionData | null;
}

// Next.js style: the page renders only the hydrated component; the server
// snapshot arrives as props from the generated wrapper.
export default function SessionPage(props: SessionPageProps) {
  const name = props?.name || "";
  const initial = props?.initial ?? null;
  return <SessionView name={name} initial={initial} />;
}

/** The browser tab's title: the same as the page's heading. */
export function documentTitle(props: SessionPageProps): string {
  return sessionTitle(props.name, props.initial);
}

export async function loadData(props?: { params?: Record<string, string>; name?: string }): Promise<SessionPageProps> {
  const name = props?.name || props?.params?.name || "";
  const initial = name ? await fetchSessionData(name, { includeEntries: false, tailEntries: SSR_TAIL_ENTRIES, projectSize: true, projectPo: true, peers: true }) : { success: false, error: "missing name" };
  return { name, initial };
}

