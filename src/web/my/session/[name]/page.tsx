import SessionView from "./SessionView.client";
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

export async function loadData(props?: { params?: Record<string, string>; name?: string }): Promise<SessionPageProps> {
  const name = props?.name || props?.params?.name || "";
  const initial = name ? await fetchSessionData(name, { includeEntries: false, tailEntries: SSR_TAIL_ENTRIES, projectSize: true, projectPo: true, peers: true }) : { success: false, error: "missing name" };
  return { name, initial };
}

